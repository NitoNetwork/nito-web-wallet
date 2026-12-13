import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CryptoWorkerCommand, CryptoWorkerResponse } from './workerProtocol';
import type { OrchardProverJob } from './orchard-prover.worker';

const proving = vi.hoisted(() => ({ send: vi.fn(), stop: vi.fn() }));
vi.mock('./orchard-prover.worker?worker', () => ({
  default: class extends EventTarget {
    postMessage(job: OrchardProverJob, [port]: MessagePort[]) { proving.send(job, port); }
    terminate = proving.stop;
  },
}));

const wasm = vi.hoisted(() => ({
  invocations: [] as Array<{ operation: string; input: Record<string, unknown> }>,
  invoke: vi.fn(),
}));

vi.mock('./wasmAbi', async () => {
  const actual = await vi.importActual<typeof import('./wasmAbi')>('./wasmAbi');
  // The serial prover uses an in-process instance rather than a Worker.
  class MockCrypto {
    invoke = wasm.invoke;
    scanBatch = (input: Record<string, unknown>) => wasm.invoke('scanOrchardBatch', input);
    dispose = vi.fn();
  }
  return {
    ...actual,
    NitoWasmCrypto: MockCrypto,
    instantiateNitoWasmCrypto: vi.fn(async () => new MockCrypto()),
  };
});

const MNEMONIC =
  'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const GENERATED_MNEMONIC =
  'legal winner thank year wave sausage worth useful legal winner thank yellow';

type WorkerMessageListener = (event: MessageEvent<unknown>) => void;

function derivedAddress(
  request: { path: string; scriptType: string },
  identity: string,
) {
  return {
    ...request,
    address: `${identity}:${request.path}`,
    publicKeyHex: '02'.padEnd(66, '1'),
    scriptHex: '0014'.padEnd(44, '2'),
  };
}

describe('crypto Worker BIP39 passphrase session', () => {
  let messageListener: WorkerMessageListener;
  let responseResolvers: Map<
    string,
    (response: CryptoWorkerResponse) => void
  >;
  let sequence: number;

  beforeEach(async () => {
    vi.resetModules();
    proving.send.mockReset();
    proving.stop.mockClear();
    wasm.invocations.length = 0;
    wasm.invoke.mockReset();
    wasm.invoke.mockImplementation(
      (operation: string, input: Record<string, unknown>) => {
        wasm.invocations.push({ operation, input: structuredClone(input) });
        if (operation === 'generateMnemonic') {
          return { mnemonic: GENERATED_MNEMONIC };
        }
        if (operation === 'deriveAddresses') {
          const mnemonic =
            typeof input.mnemonic === 'string' ? input.mnemonic : '';
          const bip39Passphrase =
            typeof input.bip39Passphrase === 'string'
              ? input.bip39Passphrase
              : '';
          const identity = `wallet-${mnemonic.length}-${bip39Passphrase.length}`;
          return (
            input.requests as Array<{ path: string; scriptType: string }>
          ).map((request) => derivedAddress(request, identity));
        }
        if (operation === 'signPsbt') {
          return { psbtBase64: 'signed' };
        }
        if (operation === 'inspectPrivateKey') {
          return {
            format: 'hex',
            compressed: true,
            addresses: [
              {
                scriptType: 'p2wpkh',
                address: 'nito1qprivate',
                publicKeyHex: '02'.padEnd(66, '3'),
                scriptHex: '0014'.padEnd(44, '4'),
                publicKeyCompressed: true,
              },
            ],
          };
        }
        if (operation === 'signPsbtWithPrivateKey') {
          return { psbtBase64: 'single-key-signed' };
        }
        if (operation === 'prepareOrchardReader' || operation === 'warmOrchardProver') return null;
        if (operation === 'scanOrchardBatch') return { related: [], result: null };
        if (operation === 'quoteScannedOrchardNotes' || operation === 'planOrchardConsolidation') return {};
        if (operation === 'buildOrchardSpend') return 'built';
        throw new Error(`Unexpected WASM operation: ${operation}`);
      },
    );

    responseResolvers = new Map();
    sequence = 0;
    vi.stubGlobal('location', { origin: 'https://wallet.nito.network' });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]))),
    );
    vi.stubGlobal(
      'addEventListener',
      vi.fn((type: string, listener: WorkerMessageListener) => {
        if (type === 'message') messageListener = listener;
      }),
    );
    vi.stubGlobal(
      'postMessage',
      vi.fn((response: CryptoWorkerResponse) => {
        if (!('ok' in response)) return;
        const cloned = structuredClone(response);
        responseResolvers.get(cloned.id)?.(cloned);
        responseResolvers.delete(cloned.id);
      }),
    );
    vi.stubGlobal('close', vi.fn());

    await import('./crypto.worker');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function request(command: CryptoWorkerCommand, proofThreads?: number): Promise<CryptoWorkerResponse> {
    const id = `request-${sequence++}`;
    const response = new Promise<CryptoWorkerResponse>((resolve) => {
      responseResolvers.set(id, resolve);
    });
    messageListener({ data: { id, command, proofThreads } } as MessageEvent<unknown>);
    return response;
  }

  function enableProverWorkers(hardwareConcurrency: number) {
    vi.stubGlobal('Worker', class {});
    vi.stubGlobal('navigator', { hardwareConcurrency });
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]),
      { headers: { 'Content-Type': 'application/wasm' } })));
    const jobs: (string | number)[] = [];
    proving.send.mockImplementation((job: OrchardProverJob, port: MessagePort) => {
      jobs.push('module' in job ? job.threads ?? 1 : job.command.type);
      port.postMessage({ result: 'module' in job ? true : 'built' });
      port.close();
    });
    return jobs;
  }

  async function prepareSession(singleKey = false) {
    const imported = await request(singleKey
      ? { type: 'importPrivateKey', privateKey: '1'.repeat(64) }
      : { type: 'importMnemonic', mnemonic: MNEMONIC });
    if (!imported.ok) throw new Error(imported.error.message);
    const { sessionId } = imported.result as { sessionId: string };
    await expect(request({ type: 'prepareNetworkSession', sessionId, orchardEnabled: true }))
      .resolves.toMatchObject({ ok: true, result: null });
    return sessionId;
  }

  it.each([
    { mode: 'in-process fallback', threads: 1, worker: false },
    { mode: 'serial worker', threads: 1, worker: true },
    { mode: 'threaded worker', threads: 4, worker: true },
  ])('defers startup through scanning and previews until the first spend ($mode)', async ({ threads, worker }) => {
    const jobs = worker ? enableProverWorkers(8) : [];
    if (!worker) vi.stubGlobal('Worker', undefined);
    if (threads === 1) vi.stubGlobal('crossOriginIsolated', false);
    const sessionId = await prepareSession();
    const preview = { sessionId, notes: [], recipients: [], feeRate: '2' };
    for (const command of [
      { type: 'scanOrchardBatch', sessionId, start: 0, reset: true, actions: new Uint8Array() },
      { type: 'quoteScannedOrchardNotes', ...preview },
      { type: 'planOrchardConsolidation', ...preview },
    ] satisfies CryptoWorkerCommand[]) {
      await expect(request(command)).resolves.toMatchObject({ ok: true });
    }
    expect(wasm.invocations.map(call => call.operation)).toEqual([
      'deriveAddresses', 'prepareOrchardReader', 'scanOrchardBatch',
      'quoteScannedOrchardNotes', 'planOrchardConsolidation',
    ]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(proving.send).not.toHaveBeenCalled();
    const spend: CryptoWorkerCommand = { type: 'buildOrchardSpend', sessionId,
      expectedRoot: '00'.repeat(32), witnesses: [], recipients: [], feeSats: '123' };
    for (let i = 0; i < 2; i++) {
      await expect(request(spend, threads)).resolves.toMatchObject({ ok: true, result: 'built', proofThreads: threads });
    }
    if (!worker) {
      expect(wasm.invocations.slice(-3).map(call => call.operation))
        .toEqual(['warmOrchardProver', 'buildOrchardSpend', 'buildOrchardSpend']);
    } else {
      expect(jobs).toEqual([threads, 'buildOrchardSpend', 'buildOrchardSpend']);
    }
    expect(fetch).toHaveBeenCalledTimes(threads === 1 ? 1 : 2);
  });

  it('starts a prover for the first shielded PSBT but not a transparent single-key payment', async () => {
    const jobs = enableProverWorkers(4);
    const sessionId = await prepareSession(true);
    const payment = { type: 'signPsbt' as const, sessionId, psbtBase64: 'unsigned', signers: [] };
    await expect(request({ ...payment })).resolves.toMatchObject({ ok: true });
    expect(jobs).toEqual([]);
    expect(wasm.invocations.map(call => call.operation)).toEqual(['inspectPrivateKey', 'signPsbtWithPrivateKey']);
    const shield = { expectedRoot: '00'.repeat(32), feeSats: '123', recipients: [] };
    await expect(request({ ...payment, shield }, 4)).resolves.toMatchObject({ ok: true, proofThreads: 4 });
    expect(jobs).toEqual([4, 'signPsbt']);
  });

  it('starts only the two half-size workers when consolidation is the first proof', async () => {
    const jobs = enableProverWorkers(16);
    const sessionId = await prepareSession();
    const group = 'wave';
    await expect(request({ type: 'openConsolidationProvers', sessionId, group }, 16))
      .resolves.toMatchObject({ ok: true, result: true, proofThreads: 16 });
    expect(jobs).toEqual([8, 8]);
    await expect(request({ type: 'buildOrchardSpend', sessionId, consolidation: true, prover: { group, slot: 1 },
      expectedRoot: '00'.repeat(32), witnesses: [], recipients: [], feeSats: '123' }, 16))
      .resolves.toMatchObject({ ok: true, result: 'built' });
    await request({ type: 'closeConsolidationProvers', sessionId, group });
    expect(jobs).toEqual([8, 8, 'buildOrchardSpend']);
    expect(proving.stop).toHaveBeenCalledTimes(2);
  });

  it('discards failed heaps, retries only an unfinished local proof, and respects a new limit', async () => {
    enableProverWorkers(8);
    const imported = await request({ type: 'importMnemonic', mnemonic: MNEMONIC });
    if (!imported.ok) throw new Error('test session failed');
    const { sessionId } = imported.result as { sessionId: string };
    const command: CryptoWorkerCommand = { type: 'buildOrchardSpend', sessionId, consolidation: true,
      expectedRoot: '00'.repeat(32), witnesses: [], recipients: [], feeSats: '123' };
    const counts: number[] = [];
    let attempts = 0;
    proving.stop.mockClear();
    proving.send.mockImplementation((job: OrchardProverJob, port: MessagePort) => {
      if ('module' in job) {
        counts.push(job.threads!);
        if (job.threads === 8) Atomics.store(job.failure!, 0, 1);
        else port.postMessage({ result: true });
      } else {
        attempts += 1;
        if (attempts === 1) port.postMessage({ error: { code: 'CRYPTO_WORKER_TERMINATED' } });
        else if (attempts === 4) port.postMessage({ error: { code: 'ORCHARD_PREPARED_STALE' } });
        else port.postMessage({ result: 'built' });
      }
      port.close();
    });
    await expect(request(command, 8)).resolves.toMatchObject({ ok: true, proofThreads: 2 });
    expect(counts).toEqual([8, 4, 2]);
    expect(proving.stop).toHaveBeenCalledTimes(2);
    await expect(request(command, 8)).resolves.toMatchObject({ ok: true, proofThreads: 2 });
    expect(counts).toEqual([8, 4, 2]);
    await expect(request(command, 1)).resolves.toMatchObject({ ok: false, error: { code: 'ORCHARD_PREPARED_STALE' } });
    expect(counts).toEqual([8, 4, 2, 1]);
    expect(attempts).toBe(4);
    proving.send.mockReset();
  });

  it('binds the normalized secret to the session without exposing it', async () => {
    const imported = await request({
      type: 'importMnemonic',
      mnemonic: MNEMONIC,
      bip39Passphrase: '\u00e9 Secret ',
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) throw new Error(imported.error.message);
    const importedSummary = imported.result as { sessionId: string };
    expect(JSON.stringify(imported.result)).not.toContain('Secret');
    expect(JSON.stringify(imported.result)).not.toContain(MNEMONIC);

    const initialDerivation = wasm.invocations.find(
      ({ operation }) => operation === 'deriveAddresses',
    );
    expect(initialDerivation?.input.bip39Passphrase).toBe('e\u0301 Secret ');

    const derived = await request({
      type: 'deriveAddresses',
      sessionId: importedSummary.sessionId,
      requests: [{ path: "m/86'/0'/0'/1/7", scriptType: 'p2tr' }],
    });
    expect(derived.ok).toBe(true);
    const derivation = wasm.invocations.at(-1);
    expect(derivation).toMatchObject({
      operation: 'deriveAddresses',
      input: { mnemonic: MNEMONIC, bip39Passphrase: 'e\u0301 Secret ' },
    });

    const signed = await request({
      type: 'signPsbt',
      sessionId: importedSummary.sessionId,
      psbtBase64: 'unsigned',
      signers: [
        {
          txid: '00'.repeat(32),
          vout: 0,
          path: "m/86'/0'/0'/1/7",
          scriptType: 'p2tr',
        },
      ],
    });
    expect(signed).toMatchObject({
      ok: true,
      result: { psbtBase64: 'signed' },
    });
    expect(wasm.invocations.at(-1)?.input.bip39Passphrase).toBe(
      'e\u0301 Secret ',
    );

    const revealed = await request({
      type: 'revealMnemonic',
      sessionId: importedSummary.sessionId,
    });
    expect(revealed).toMatchObject({
      ok: true,
      result: { mnemonic: MNEMONIC, wordCount: 12 },
    });
    expect(JSON.stringify(revealed)).not.toContain('Secret');

    const replacement = await request({
      type: 'importMnemonic',
      mnemonic: MNEMONIC,
      bip39Passphrase: 'replacement',
    });
    expect(replacement.ok).toBe(true);
    if (!replacement.ok) throw new Error(replacement.error.message);
    const replacementSessionId = (replacement.result as { sessionId: string })
      .sessionId;

    await expect(
      request({
        type: 'deriveAddresses',
        sessionId: importedSummary.sessionId,
        requests: [{ path: "m/84'/0'/0'/0/0", scriptType: 'p2wpkh' }],
      }),
    ).resolves.toMatchObject({
      ok: false,
      error: { code: 'SESSION_LOCKED' },
    });

    await request({
      type: 'deriveAddresses',
      sessionId: replacementSessionId,
      requests: [{ path: "m/84'/0'/0'/0/0", scriptType: 'p2wpkh' }],
    });
    expect(wasm.invocations.at(-1)?.input.bip39Passphrase).toBe(
      'replacement',
    );

    const created = await request({
      type: 'createMnemonic',
      wordCount: 12,
      bip39Passphrase: 'created-secret',
    });
    expect(created).toMatchObject({
      ok: true,
      result: { mnemonic: GENERATED_MNEMONIC, source: 'bip39-hd' },
    });
    expect(JSON.stringify(created)).not.toContain('created-secret');
  });

  it('keeps email and single-key sessions outside the BIP39 passphrase contract', async () => {
    const email = await request({
      type: 'importEmailCredentials',
      email: 'alice@example.com',
      password: 'email password',
    });
    expect(email.ok).toBe(true);
    if (!email.ok) throw new Error(email.error.message);
    const emailSessionId = (email.result as { sessionId: string }).sessionId;
    const emailPrimaryDerivation = wasm.invocations.find(
      ({ operation }) => operation === 'deriveAddresses',
    );
    expect(emailPrimaryDerivation?.input).not.toHaveProperty(
      'bip39Passphrase',
    );

    await request({
      type: 'deriveAddresses',
      sessionId: emailSessionId,
      requests: [{ path: "m/84'/0'/0'/0/1", scriptType: 'p2wpkh' }],
    });
    expect(wasm.invocations.at(-1)?.input).not.toHaveProperty(
      'bip39Passphrase',
    );

    await request({
      type: 'signPsbt',
      sessionId: emailSessionId,
      psbtBase64: 'email-unsigned',
      signers: [
        {
          txid: '11'.repeat(32),
          vout: 0,
          path: "m/84'/0'/0'/0/1",
          scriptType: 'p2wpkh',
        },
      ],
    });
    expect(wasm.invocations.at(-1)).toMatchObject({ operation: 'signPsbt' });
    expect(wasm.invocations.at(-1)?.input).not.toHaveProperty(
      'bip39Passphrase',
    );

    const singleKey = await request({
      type: 'importPrivateKey',
      privateKey: '1'.repeat(64),
    });
    expect(singleKey.ok).toBe(true);
    if (!singleKey.ok) throw new Error(singleKey.error.message);
    const singleKeySessionId = (singleKey.result as { sessionId: string })
      .sessionId;
    await request({
      type: 'signPsbt',
      sessionId: singleKeySessionId,
      psbtBase64: 'single-key-unsigned',
      signers: [
        {
          txid: '22'.repeat(32),
          vout: 0,
          scriptType: 'p2wpkh',
          publicKeyCompressed: true,
        },
      ],
    });
    expect(wasm.invocations.at(-1)).toMatchObject({
      operation: 'signPsbtWithPrivateKey',
    });
    expect(wasm.invocations.at(-1)?.input).not.toHaveProperty(
      'bip39Passphrase',
    );
  });
});
