import { bech32m } from 'bech32';
import { describe, expect, it, vi } from 'vitest';

import { encodeOrchardAddress } from '../crypto/orchardAddress';
import type { CryptoWorkerCommand } from '../crypto/workerProtocol';
import * as compact from '../network/orchardCompact';
import { createOrchardWallet, supportsPairedProofs } from './orchardWallet';

vi.mock('../network/orchardCompact', async (importOriginal) => ({
  ...await importOriginal<typeof compact>(),
  assertOrchardAnchor: vi.fn(),
  readOrchardSnapshot: vi.fn(),
}));

it('uses paired proof engines when CPU and memory allow it, including on touch devices', () => {
  const device = { hardwareConcurrency: 16, deviceMemory: 8 as number | undefined, maxTouchPoints: 0 };
  vi.stubGlobal('crossOriginIsolated', true);
  vi.stubGlobal('navigator', device);
  try {
    expect(supportsPairedProofs(28)).toBe(true);
    expect(supportsPairedProofs(43)).toBe(false);
    device.deviceMemory = 16;
    expect(supportsPairedProofs(43)).toBe(true);
    device.maxTouchPoints = 5;
    expect(supportsPairedProofs(43)).toBe(true);
    device.maxTouchPoints = 0;
    device.deviceMemory = undefined;
    expect(supportsPairedProofs(28)).toBe(false);
    device.deviceMemory = 16;
    device.hardwareConcurrency = 4;
    expect(supportsPairedProofs(28)).toBe(false);
    device.hardwareConcurrency = 16;
    vi.stubGlobal('crossOriginIsolated', false);
    expect(supportsPairedProofs(28)).toBe(false);
  } finally { vi.unstubAllGlobals(); }
});

const address = encodeOrchardAddress('ab'.repeat(43), 'testnet');
const txid = 'ab'.repeat(32);
const signedOrchardHex = '0300000000060000';
const amount = BigInt(1_000_000);
const quote = {
  feeSats: '14000',
  virtualSize: 7000,
  spentValueSats: '5000000',
  spentPositions: [0],
};

function setup(network: 'mainnet' | 'testnet' = 'testnet') {
  const signal = new AbortController().signal;
  const includedTxids = new Set<string>();
  const snapshot = {
    expectedRoot: '00'.repeat(32),
    total: 1,
    result: { confirmedSats: '5000000', notes: [{ position: 0, valueSats: '5000000' }], usedIndices: [0] },
    height: 103,
    tip: '01'.repeat(32),
    includedTxids,
    origins: new Map([[0, { height: 103, txid }]]),
  };
  vi.mocked(compact.assertOrchardAnchor)
    .mockReset()
    .mockResolvedValue(undefined);
  vi.mocked(compact.readOrchardSnapshot)
    .mockReset()
    .mockResolvedValue(snapshot);
  const build = vi
    .fn()
    .mockResolvedValue({ ...quote, txid, rawTransactionHex: signedOrchardHex });
  const worker: Parameters<typeof createOrchardWallet>[0] = {
    request: vi.fn(async (command: CryptoWorkerCommand) => {
      switch (command.type) {
        case 'planOrchardConsolidation':
          return {
            before: command.notes.length, after: 1, directMaxSats: null, laterFeeSats: '0', paymentFeeSats: '0',
            batches: [{ positions: command.notes.map(n => n.position), amountSats: '54968000',
              feeSats: '32000', virtualSize: 16000, weight: 63840 }],
          };
        case 'buildOrchardSpend':
          return build();
        case 'quoteScannedOrchardNotes':
          return { ...quote, feeSats: (BigInt(command.feeRate) * BigInt(quote.virtualSize)).toString() };
        case 'deriveOrchardAddress':
          return { address: encodeOrchardAddress('ab'.repeat(43), network), index: command.index, path: `m/96'/0'/0'/${command.internal ? 1 : 0}/${command.index}` };
        case 'getOrchardWitnesses':
          return [];
        default:
          throw new Error('Unexpected worker request');
      }
    }) as Parameters<typeof createOrchardWallet>[0]['request'],
  };
  const client = {
    request: vi.fn(),
    disconnect: vi.fn(),
    keepAliveWhileProving: vi.fn(() => vi.fn()),
    broadcastTransaction: vi.fn().mockResolvedValue(txid),
  };
  const wallet = createOrchardWallet(
    worker,
    'test-session',
    network,
    () => client,
  );
  wallet.setChainTip(network === 'testnet' ? 103 : undefined);
  return { wallet, worker, client, signal, includedTxids, build, snapshot };
}

const autoFee = { rate: BigInt(2), automatic: true };
const outputs = [{ address, amountSats: amount }];

function verifiedSession() {
  const session = setup();
  const { snapshot } = session;
  const shared = {
    blockHeight: snapshot.height,
    tipHash: snapshot.tip,
    verifiedTipToken: Symbol() as symbol | undefined,
    orchardMempoolRevision: vi.fn().mockResolvedValue(null),
    request: vi.fn(),
  };
  const read = vi.mocked(compact.readOrchardSnapshot).mockImplementation(async (_client, _signal, cursor) => {
    cursor.complete = cursor.checkpoint = snapshot;
    return snapshot;
  });
  return { ...session, shared, read };
}

describe('Orchard confirmed snapshot lifetime', () => {
  it('updates the mempool without rescanning a complete balance on the same verified tip', async () => {
    const { wallet, worker, shared, read, signal, snapshot } = verifiedSession();
    const first = '11'.repeat(16);
    const second = '22'.repeat(16);
    const incomingTxid = '33'.repeat(32);
    const page = { tip: snapshot.tip, rows: [], sample: 1, next: null, revision: first, latest: first };
    shared.orchardMempoolRevision.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    shared.request.mockResolvedValueOnce(page).mockResolvedValueOnce({
      ...page, revision: second, latest: second, sample: 2, rows: [[incomingTxid, btoa('a'.repeat(148))]],
    });
    vi.mocked(worker.request).mockResolvedValueOnce([{ index: 0, valueSats: '25000' }]);
    expect((await wallet.sync(signal, shared)).mempool?.incoming).toBe(BigInt(0));
    const onProgress = vi.fn();
    const updated = await wallet.sync(signal, shared, onProgress);
    expect(onProgress).not.toHaveBeenCalled();
    expect(updated.confirmedSats).toBe(BigInt(5_000_000));
    expect(updated.mempool?.incoming).toBe(BigInt(25_000));
    expect(updated.mempool?.notes[0]?.txid).toBe(incomingTxid);
    expect(read).toHaveBeenCalledTimes(1);
    expect(shared.orchardMempoolRevision).toHaveBeenCalledTimes(2);
    expect(shared.request.mock.calls).toEqual([
      ['blockchain.nito.private.v2.mempool.read', [null, null, 0]],
      ['blockchain.nito.private.v2.mempool.read', [first, null, 0]],
    ]);
  });

  it.each(['rotation', 'missing token', 'hash', 'height', 'partial', 'replacement'])(
    'requires revalidation after a %s change', async change => {
      const { wallet, shared, read, signal, snapshot } = verifiedSession();
      await wallet.sync(signal, shared);
      const cursor = read.mock.calls[0][2];
      switch (change) {
        case 'rotation': shared.verifiedTipToken = Symbol(); break;
        case 'missing token': shared.verifiedTipToken = undefined; break;
        case 'hash': shared.tipHash = 'ff'.repeat(32); break;
        case 'height': shared.blockHeight++; break;
        case 'partial': cursor.checkpoint = undefined; break;
        case 'replacement': cursor.checkpoint = cursor.complete = { ...snapshot }; break;
      }
      await wallet.sync(signal, shared);
      expect(read).toHaveBeenCalledTimes(2);
    },
  );

  it('does not authorize a snapshot if the subscription changes during the scan', async () => {
    const { wallet, shared, read, signal, snapshot } = verifiedSession();
    read.mockImplementationOnce(async (_client, _signal, cursor) => {
      cursor.checkpoint = cursor.complete = snapshot;
      shared.verifiedTipToken = Symbol();
      return snapshot;
    });
    await wallet.sync(signal, shared);
    await wallet.sync(signal, shared);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('preserves the local scan across a disconnect but requires successful verification even at the same tip', async () => {
    const { wallet, shared, read, signal, snapshot } = verifiedSession();
    await wallet.sync(signal, shared);
    const cursor = read.mock.calls[0][2];
    wallet.setChainTip(undefined, 'connection-lost');
    await expect(wallet.sync(signal, shared)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    wallet.setChainTip(snapshot.height);
    read.mockRejectedValueOnce(new Error('index unavailable'));
    await expect(wallet.sync(signal, shared)).rejects.toThrow('index unavailable');
    expect(read.mock.calls[1][2]).toBe(cursor);
    expect(cursor.complete).toBe(snapshot);
    expect(shared.orchardMempoolRevision).toHaveBeenCalledTimes(1);
    await wallet.sync(signal, shared);
    await wallet.sync(signal, shared);
    expect(read).toHaveBeenCalledTimes(3);
    expect(read.mock.calls[2][2]).toBe(cursor);
  });

  it('resumes a verified partial checkpoint after interruption without publishing it as a balance', async () => {
    const { wallet, shared, read, signal, snapshot } = verifiedSession();
    const checkpoint = { ...snapshot, height: snapshot.height - 1, tip: '45'.repeat(32) };
    read.mockImplementationOnce(async (_client, linked, cursor) => {
      wallet.setChainTip(undefined, 'connection-lost');
      cursor.checkpoint = checkpoint;
      linked.throwIfAborted();
      throw new Error('Expected the interrupted scan to be cancelled');
    });
    await expect(wallet.sync(signal, shared)).rejects.toMatchObject({ name: 'AbortError' });
    expect(shared.orchardMempoolRevision).not.toHaveBeenCalled();
    shared.verifiedTipToken = Symbol();
    wallet.setChainTip(snapshot.height);
    read.mockImplementationOnce(async (_client, _signal, cursor) => {
      expect(cursor.checkpoint).toBe(checkpoint);
      expect(cursor.complete).toBeUndefined();
      cursor.complete = cursor.checkpoint = snapshot;
      return snapshot;
    });
    await expect(wallet.sync(signal, shared)).resolves.toMatchObject({ confirmedSats: BigInt(5_000_000) });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('discards the previous scan on deactivation, including after a disconnect (%s)', async offline => {
    const { wallet, shared, read, signal, snapshot } = verifiedSession();
    await wallet.sync(signal, shared);
    const cursor = read.mock.calls[0][2];
    if (offline) wallet.setChainTip(undefined, 'connection-lost');
    wallet.setChainTip(undefined);
    wallet.setChainTip(snapshot.height);
    read.mockImplementationOnce(async (_client, _signal, next) => {
      expect(next).not.toBe(cursor);
      expect(next).toEqual({});
      return snapshot;
    });
    await wallet.sync(signal, shared);
    expect(read).toHaveBeenCalledTimes(2);
    wallet.dispose();
    await expect(wallet.sync(signal, shared)).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(2);
  });
});

async function signedPayment(wallet: ReturnType<typeof createOrchardWallet>, signal: AbortSignal, recipients = outputs) {
  const preview = await wallet.preview(recipients, autoFee, signal);
  return wallet.sign(preview, signal);
}

describe('Testnet Orchard session operations', () => {
  it.each([
    { available: 51, selected: 50, remaining: 1_000_000 },
    { available: 50, selected: 50, remaining: 0 },
    { available: 52, selected: 49, remaining: 0 },
  ])('reports a MAX note limit for $selected of $available notes only if the action cap binds', async ({ available, selected, remaining }) => {
    const { wallet, worker, client, signal, snapshot } = setup();
    snapshot.result.notes = Array.from({ length: available }, (_, position) => ({
      position, valueSats: position >= selected && selected < 50 ? '1' : amount.toString(),
    }));
    snapshot.result.confirmedSats = snapshot.result.notes.reduce((sum, n) => sum + BigInt(n.valueSats), BigInt(0)).toString();
    snapshot.origins = new Map(snapshot.result.notes.map(n => [n.position, { height: snapshot.height, txid }]));
    await wallet.sync(signal);
    const spent = amount * BigInt(selected);
    const maximum = spent - amount - BigInt(quote.feeSats);
    vi.mocked(worker.request).mockResolvedValueOnce({
      ...quote, spentPositions: snapshot.result.notes.slice(0, selected).map(n => n.position),
      spentValueSats: spent.toString(), maxAmountSats: maximum.toString(),
    });
    const result = await wallet.quoteMaxAmount([outputs[0], { address, amountSats: BigInt(0) }], 1, autoFee);
    expect(result.amountSats).toBe(maximum);
    expect(result.noteLimit).toEqual(remaining ? { usedNotes: selected, remainingSats: BigInt(remaining) } : undefined);
    expect(client.broadcastTransaction).not.toHaveBeenCalled();
  });

  it('returns the address and its derivation metadata together', async () => {
    const { wallet } = setup();
    await expect(wallet.deriveAddress(1)).resolves.toEqual({ address, path: "m/96'/0'/0'/0/1", index: 1 });
  });

  it('uses the active transparent connection without closing it after the Orchard scan', async () => {
    const { wallet, client, signal } = setup();
    const sharedClient = { request: vi.fn(), disconnect: vi.fn() };
    const onProgress = vi.fn();
    await expect(wallet.sync(signal, sharedClient, onProgress)).resolves.toMatchObject({
      confirmedSats: BigInt(5_000_000),
    });
    expect(compact.readOrchardSnapshot).toHaveBeenCalledWith(
      sharedClient, expect.any(AbortSignal), expect.any(Object), 'testnet', expect.any(Function), onProgress,
    );
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(sharedClient.disconnect).not.toHaveBeenCalled();
  });

  it('releases an acknowledged spend missing across two later complete mempool polls', async () => {
    const { wallet, signal } = setup();
    let sample = 21;
    const rev = '77'.repeat(16);
    const shared = {
      orchardMempoolRevision: async () => rev,
      request: vi.fn().mockImplementation(async () => ({
        revision: rev, latest: rev, tip: '01'.repeat(32), next: null, rows: [], sample,
      })),
    };
    const payment = await signedPayment(wallet, signal);
    await wallet.broadcast(payment, signal);
    for (const current of [21, 21, 22]) {
      sample = current;
      const balance = await wallet.sync(signal, shared);
      expect(balance.availableNotes).toHaveLength(0);
      expect(balance.mempool?.awaitingObservation).toBe(true);
    }
    sample++;
    const result = await wallet.sync(signal, shared);
    expect(result.availableNotes).toHaveLength(1);
    expect(result.pendingOutgoingSats).toBe(BigInt(0));
  });

  it('previews without signing and signs only the current reviewed quote', async () => {
    const { wallet, client, signal, build } = setup();
    const first = await wallet.preview(outputs, autoFee, signal);
    const review = await wallet.preview(outputs, autoFee, signal);
    expect(review).toEqual({ recipients: outputs, amountSats: amount, feeRate: autoFee.rate, feeSats: BigInt(quote.feeSats) });
    await expect(wallet.sign(first, signal)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    await expect(wallet.broadcast({ ...review, txid }, signal)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    expect(build).not.toHaveBeenCalled();
    expect(client.broadcastTransaction).not.toHaveBeenCalled();
    const payment = await wallet.sign(review, signal);
    expect(build).toHaveBeenCalledTimes(1);
    expect(payment).toEqual({ ...review, txid });
    await expect(wallet.sign(review, signal)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    await expect(wallet.broadcast(payment, signal)).resolves.toBe(txid);
  });

  it.each([1, 5])('uses the quoted automatic rate of %i for both review and signing', async (rate) => {
    const { wallet, worker, build, signal } = setup();
    const fee = { rate: BigInt(rate), automatic: true };
    const review = await wallet.preview(outputs, fee, signal);
    expect(review.feeRate).toBe(fee.rate);
    expect(review.feeSats).toBe(BigInt(quote.virtualSize) * fee.rate);
    build.mockResolvedValueOnce({ ...quote, txid, rawTransactionHex: signedOrchardHex, feeSats: review.feeSats.toString() });
    const signed = await wallet.sign(review, signal);
    expect(signed.feeSats).toBe(review.feeSats);
    expect(worker.request).toHaveBeenCalledWith(expect.objectContaining({
      type: 'buildOrchardSpend', feeRate: String(rate), feeSats: review.feeSats.toString(),
    }));
  });

  it('rejects an automatic rate above the safety ceiling', async () => {
    const { wallet, signal } = setup();
    await expect(wallet.preview(outputs, { rate: BigInt(1001), automatic: true }, signal))
      .rejects.toMatchObject({ code: 'ORCHARD_FEE' });
  });

  it('retries an uncertain broadcast with the exact signed bytes and clears it after confirmation', async () => {
    const { wallet, client, signal, includedTxids } = setup();
    const payment = await signedPayment(wallet, signal);
    client.broadcastTransaction.mockRejectedValueOnce(
      new Error('Electrum connection closed'),
    );
    await expect(
      wallet.broadcast({ ...payment }, signal),
    ).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    await expect(wallet.broadcast(payment, signal)).rejects.toThrow(
      'Electrum connection closed',
    );
    const uncertain = await wallet.sync(signal);
    expect(uncertain.pendingOutgoingSats).toBe(amount + BigInt(quote.feeSats));
    expect(uncertain.retryablePayment).toBe(payment);
    await expect(signedPayment(wallet, signal)).rejects.toMatchObject(
      { code: 'ORCHARD_PENDING' },
    );
    await expect(wallet.broadcast(payment, signal)).resolves.toBe(txid);
    expect((await wallet.sync(signal)).retryablePayment).toBeUndefined();
    expect(client.broadcastTransaction.mock.calls).toEqual([
      [signedOrchardHex, txid],
      [signedOrchardHex, txid],
    ]);
    includedTxids.add(txid);
    expect((await wallet.sync(signal)).pendingOutgoingSats).toBe(BigInt(0));
  });

  it('reuses scanned notes for a quote, reserves them while pending, and retries identical cancellation bytes', async () => {
    const { wallet, worker, build, client, signal, includedTxids } = setup();
    expect((await wallet.sync(signal)).availableNotes).toEqual([{ txid, height: 103, position: 0, valueSats: BigInt(5000000) }]);
    const payment = await signedPayment(wallet, signal);
    expect(worker.request).toHaveBeenCalledWith(expect.objectContaining({ type: 'quoteScannedOrchardNotes' }));
    await wallet.broadcast(payment, signal);
    const awaiting = await wallet.sync(signal);
    expect(awaiting.availableNotes).toEqual([]);
    expect(awaiting.pendingReceipt).toEqual({ txid });
    const terms = wallet.quoteCancellation(txid);
    const replacement = 'bb'.repeat(32);
    expect(terms.feeSats).toBe(BigInt(49000));
    build.mockResolvedValueOnce({ ...quote, txid: replacement, feeSats: '49000', rawTransactionHex: signedOrchardHex + 'bb' });
    client.broadcastTransaction.mockRejectedValueOnce(new Error('Lost reply'));
    await expect(wallet.cancelPayment(terms, signal)).rejects.toThrow('Lost reply');
    expect(worker.request).toHaveBeenCalledWith(expect.objectContaining({ type: 'deriveOrchardAddress', internal: true }));
    expect(worker.request).toHaveBeenCalledWith(expect.objectContaining({ type: 'buildOrchardSpend', recipients: [expect.objectContaining({ amountSats: '4951000' })], feeSats: '49000' }));
    client.broadcastTransaction.mockResolvedValueOnce(replacement);
    await expect(wallet.cancelPayment(terms, signal)).resolves.toBe(replacement);
    expect(build).toHaveBeenCalledTimes(2);
    expect(client.broadcastTransaction.mock.calls[1]).toEqual(client.broadcastTransaction.mock.calls[2]);
    expect((await wallet.sync(signal)).pendingOutgoingSats).toBe(terms.feeSats);
    includedTxids.add(replacement);
    const mined = await wallet.sync(signal);
    expect(mined.confirmedReplacement).toEqual({ txid: replacement, replacementOf: txid });
    expect(mined.pendingOutgoingSats).toBe(BigInt(0));
    expect(() => wallet.quoteCancellation(txid)).toThrow();
  });

  it('refuses to broadcast a proof anchored to a reorganized block', async () => {
    const { wallet, client, signal } = setup();
    const payment = await signedPayment(wallet, signal);
    vi.mocked(compact.assertOrchardAnchor).mockRejectedValueOnce(new compact.OrchardAnchorChangedError());
    await expect(wallet.broadcast(payment, signal)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    expect(client.broadcastTransaction).not.toHaveBeenCalled();
    expect((await wallet.sync(signal)).pendingOutgoingSats).toBe(BigInt(0));
  });

  it('rejects stale signatures and blocks further requests after disposal', async () => {
    const { wallet, worker, client, signal, build } = setup();
    build.mockImplementationOnce(async () => {
      wallet.clearPrepared();
      return { ...quote, txid, rawTransactionHex: signedOrchardHex };
    });
    await expect(signedPayment(wallet, signal)).rejects.toMatchObject(
      { code: 'ORCHARD_PREPARED_STALE' },
    );
    expect(client.broadcastTransaction).not.toHaveBeenCalled();
    const beforeDisposal = vi.mocked(worker.request).mock.calls.length;
    wallet.dispose();
    await expect(wallet.sync(signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(worker.request).toHaveBeenCalledTimes(beforeDisposal);
  });

  it('rejects a mainnet recipient before the worker signs or contacts Electrum', async () => {
    const { wallet, worker, signal } = setup();
    await expect(
      wallet.preview([{ address: '1LqBGSKuX5yYUonjxT5qGfpUsXKYYWeabA', amountSats: amount }], autoFee, signal),
    ).rejects.toMatchObject({ code: 'ORCHARD_RECIPIENT' });
    expect(compact.readOrchardSnapshot).not.toHaveBeenCalled();
    expect(worker.request).not.toHaveBeenCalled();
  });

  it.each(['0200000000060000', '0300000000010100', '0300000000060100'])(
    'rejects a signed payment with a nonreplaceable header or transparent input (%s)',
    async (rawTransactionHex) => {
      const { wallet, signal, build, client } = setup();
      build.mockResolvedValueOnce({ ...quote, txid, rawTransactionHex });
      await expect(signedPayment(wallet, signal)).rejects.toMatchObject({
        code: 'ORCHARD_WORKER_RESPONSE',
      });
      expect(client.broadcastTransaction).not.toHaveBeenCalled();
    },
  );

  it('uses Orchard funding for a transparent Testnet recipient', async () => {
    const { wallet, worker, signal, client } = setup();
    const outputKey = new Uint8Array(32).fill(0x11);
    const recipientAddress = bech32m.encode('tn', [1, ...bech32m.toWords(outputKey)]);
    const payment = await signedPayment(wallet, signal, [{ address: recipientAddress, amountSats: amount }]);
    expect(worker.request).toHaveBeenCalledWith(expect.objectContaining({
      type: 'buildOrchardSpend',
      recipients: [{ amountSats: amount.toString(), transparentScriptHex: `5120${'11'.repeat(32)}` }],
    }));
    await expect(wallet.broadcast(payment, signal)).resolves.toBe(txid);
    expect(client.broadcastTransaction).toHaveBeenCalledWith(signedOrchardHex, txid);
  });
});

async function consolidationFixture(network: 'mainnet' | 'testnet') {
  const harness = setup(network);
  const { wallet, signal, snapshot, worker, build } = harness;
  if (network === 'mainnet') snapshot.height = 1_165_433;
  snapshot.result.notes = Array.from({ length: 11 }, (_, position) => ({ position, valueSats: '5000000' }));
  snapshot.result.confirmedSats = '55000000';
  snapshot.origins = new Map(snapshot.result.notes.map(n => [n.position, { height: snapshot.height, txid }]));
  if (network === 'mainnet') {
    wallet.setChainTip(1_165_432);
    await expect(wallet.quoteConsolidation(autoFee)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    expect(worker.request).not.toHaveBeenCalled();
  }
  wallet.setChainTip(snapshot.height);
  await wallet.sync(signal);
  const review = await wallet.quoteConsolidation(autoFee);
  expect(review.after).toBe(1);
  wallet.consolidation.show(review);
  const result = {
    feeSats: '32000', virtualSize: 16000, spentValueSats: '55000000',
    spentPositions: snapshot.result.notes.map(n => n.position), rawTransactionHex: signedOrchardHex, txid,
  };
  build.mockResolvedValue(result);
  return { ...harness, review, result };
}

it.each(['mainnet', 'testnet'] as const)('keeps %s consolidation through a transient disconnect but requires a fresh scan and explicit relay', async network => {
  const { wallet, signal, snapshot, client, build, review, result } = await consolidationFixture(network);
  build.mockImplementationOnce(async () => {
    wallet.setChainTip(undefined, 'connection-lost');
    return result;
  });
  const preparing = wallet.consolidation.prepare(review);
  await vi.waitFor(() => expect(wallet.consolidation.getSnapshot()?.batches[0].status).toBe('verifying'));
  expect(compact.assertOrchardAnchor).not.toHaveBeenCalled();
  wallet.setChainTip(snapshot.height);
  await preparing;
  expect(client.keepAliveWhileProving.mock.results[0].value).toHaveBeenCalled();
  expect(wallet.consolidation.getSnapshot()?.batches[0].status).toBe('signed');
  wallet.setChainTip(undefined, 'connection-lost');
  await expect(wallet.consolidation.broadcast(review)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
  wallet.setChainTip(snapshot.height);
  await expect(wallet.consolidation.broadcast(review)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
  await wallet.sync(signal);
  expect(client.broadcastTransaction).not.toHaveBeenCalled();
  await wallet.consolidation.broadcast(review);
  expect(client.broadcastTransaction).toHaveBeenCalledWith(signedOrchardHex, txid);
  expect(build).toHaveBeenCalledTimes(1);
});

it('aborts unfinished verification if the wallet locks during a disconnect', async () => {
  const { wallet, review, build, result, client } = await consolidationFixture('testnet');
  build.mockImplementationOnce(async () => {
    wallet.setChainTip(undefined, 'connection-lost');
    return result;
  });
  const preparing = wallet.consolidation.prepare(review);
  await vi.waitFor(() => expect(wallet.consolidation.getSnapshot()?.batches[0].status).toBe('verifying'));
  wallet.dispose();
  await expect(preparing).rejects.toThrow();
  expect(wallet.consolidation.getSnapshot()).toBeUndefined();
  expect(client.broadcastTransaction).not.toHaveBeenCalled();
  expect(compact.assertOrchardAnchor).not.toHaveBeenCalled();
});

it.each(['rollback', 'lock', 'unmount'])('discards a suspended consolidation on %s', async reason => {
  const { wallet, review, client } = await consolidationFixture('mainnet');
  await wallet.consolidation.prepare(review);
  wallet.setChainTip(undefined, 'connection-lost');
  expect(wallet.consolidation.getSnapshot()?.batches[0].status).toBe('signed');
  if (reason === 'lock') wallet.dispose();
  else wallet.setChainTip(reason === 'rollback' ? 1_165_432 : undefined);
  expect(wallet.consolidation.getSnapshot()).toBeUndefined();
  wallet.setChainTip(1_165_433);
  await expect(wallet.consolidation.broadcast(review)).rejects.toThrow();
  expect(client.broadcastTransaction).not.toHaveBeenCalled();
});

it('allows Mainnet consolidation only from H+1 and invalidates its review after an activation rollback', async () => {
  const { wallet, review, client } = await consolidationFixture('mainnet');
  await wallet.consolidation.prepare(review);
  expect(wallet.consolidation.getSnapshot()?.batches[0].status).toBe('signed');
  vi.mocked(compact.assertOrchardAnchor).mockRejectedValueOnce(new compact.OrchardAnchorChangedError());
  await expect(wallet.consolidation.broadcast(review)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
  expect(client.broadcastTransaction).not.toHaveBeenCalled();
  wallet.setChainTip(1_165_432);
  expect(wallet.consolidation.getSnapshot()).toBeUndefined();
  await expect(wallet.consolidation.prepare(review)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
  await expect(wallet.consolidation.broadcast(review)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
  wallet.setChainTip(1_165_433);
  expect(() => wallet.consolidation.show(review)).toThrow('ORCHARD_PREPARED_STALE');
  expect(client.broadcastTransaction).not.toHaveBeenCalled();
});

it('revokes address generation, preview, signing and relay when Mainnet rolls back to activation', async () => {
  const { wallet, worker, client, signal } = setup('mainnet');
  const mainOutputs = [{ address: encodeOrchardAddress('ab'.repeat(43), 'mainnet'), amountSats: amount }];
  for (const height of [undefined, 1_165_431, 1_165_432]) {
    wallet.setChainTip(height);
    await expect(wallet.quoteMaxAmount(mainOutputs, 0, autoFee)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    await expect(wallet.deriveAddress(0)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    await expect(wallet.preview(mainOutputs, autoFee, signal)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
  }
  expect(worker.request).not.toHaveBeenCalled();
  wallet.setChainTip(1_165_433);
  const review = await wallet.preview(mainOutputs, autoFee, signal);
  const signed = await wallet.sign(review, signal);
  wallet.setChainTip(1_165_432);
  await expect(wallet.broadcast(signed, signal)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
  wallet.setChainTip(1_165_433);
  await expect(wallet.sign(review, signal)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
  await expect(wallet.broadcast(signed, signal)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
  expect(client.broadcastTransaction).not.toHaveBeenCalled();
  await expect(wallet.preview(outputs, autoFee, signal)).rejects.toMatchObject({ code: 'ORCHARD_RECIPIENT' });
  await expect(wallet.preview(mainOutputs, autoFee, signal)).resolves.toMatchObject({ amountSats: amount });
});
