import { orchardWalletActive, type NitoNetwork } from '../network/nitoNetworks';
import { OrchardMempoolView, type PendingOrchardNote } from '../network/orchardMempool';
import { bytesToHex } from '@noble/hashes/utils.js';
import { OrchardConsolidation, OrchardConsolidationRequired, type OrchardConsolidationReview } from './orchardConsolidation';
import type { CryptoWorkerClient } from '../crypto/cryptoWorkerClient';
import type { SyncCacheClient } from './syncCacheClient';
import { decodeOrchardAddress, isOrchardRecipient } from '../crypto/orchardAddress';
import type {
  CryptoWorkerCommand,
  CryptoWorkerResultByCommand,
  DerivedOrchardAddress,
  OrchardRecipient,
} from '../crypto/workerProtocol';
import {
  ELECTRUM_MAX_TRANSACTION_HEX_CHARACTERS,
  MAX_STANDARD_TX_WEIGHT,
  NitoElectrumClient,
  scriptPubKeyForNitoAddress,
} from '../network/electrum';
import {
  assertOrchardAnchor,
  OrchardAnchorChangedError,
  readOrchardSnapshot,
  type OrchardBatch,
  type OrchardChainSnapshot,
  type OrchardScanCursor,
  type OrchardWitness,
} from '../network/orchardCompact';

const ZERO = BigInt(0);
const MAX_MONEY = BigInt('128456589000000000');
const MAX_AUTOMATIC_FEE_RATE = BigInt(1000);
const MAX_FEE_RATE = BigInt(10_000);
const MAX_ORCHARD_ACTIONS = 50;
const ORCHARD_SPEND_HEADER = '03000000000600';

export class OrchardWalletError extends Error {
  constructor(
    readonly code:
      | 'ORCHARD_BUSY'
      | 'ORCHARD_PENDING'
      | 'ORCHARD_RECIPIENT'
      | 'ORCHARD_AMOUNT'
      | 'ORCHARD_FEE'
      | 'ORCHARD_PREPARED_STALE'
      | 'ORCHARD_WORKER_RESPONSE',
  ) {
    super(code);
    this.name = 'OrchardWalletError';
  }
}

export type OrchardBalance = Readonly<{
  tip: string;
  availableNotes: OrchardNote[];
  confirmedTxids: ReadonlySet<string>;
  confirmedSats: bigint;
  pendingOutgoingSats: bigint;
  consolidationFees?: { unobserved: bigint; totalPending: bigint };
  mempool?: {
    revision: string;
    notes: PendingOrchardNote[];
    incoming: bigint;
    reserved: bigint;
    localPaymentObserved: boolean;
    awaitingObservation: boolean;
  };
  retryablePayment?: OrchardPreparedPayment;
  pendingReceipt?: { txid: string; replacementOf?: string };
  confirmedReplacement?: { txid: string; replacementOf: string };
  usedIndices: number[];
  height: number;
}>;

export type OrchardNote = Readonly<{
  position: number;
  valueSats: bigint;
  txid: string;
  height: number;
}>;
export type OrchardCancellationQuote = Readonly<{
  replacesTxid: string;
  originalFeeSats: bigint;
  feeSats: bigint;
}>;

type OrchardFee = { rate: bigint; automatic: boolean };
type PaymentOutput = Readonly<{ address: string; amountSats: bigint }>;
export type OrchardMaxQuote = Readonly<{
  amountSats: bigint;
  noteLimit?: { usedNotes: number; remainingSats: bigint };
}>;

export type OrchardPaymentQuote = Readonly<{
  recipients: readonly PaymentOutput[];
  feeRate: bigint;
  amountSats: bigint;
  feeSats: bigint;
}>;

export type OrchardPreparedPayment = OrchardPaymentQuote &
  Readonly<{ txid: string }>;

export type OrchardWallet = {
  consolidation: OrchardConsolidation;
  quoteConsolidation(fee: OrchardFee): Promise<OrchardConsolidationReview>;
  setChainTip(height: number | undefined, reason?: 'connection-lost'): void;
  sync(
    signal: AbortSignal,
    client?: OrchardScanClient,
    onProgress?: (percent: number) => void,
  ): Promise<OrchardBalance>;
  deriveAddress(index: number): Promise<DerivedOrchardAddress>;
  quoteMaxAmount(outputs: readonly PaymentOutput[], targetIndex: number, fee: OrchardFee): Promise<OrchardMaxQuote>;
  preview(
    outputs: readonly PaymentOutput[],
    fee: OrchardFee,
    signal: AbortSignal,
  ): Promise<OrchardPaymentQuote>;
  sign(quote: OrchardPaymentQuote, signal: AbortSignal): Promise<OrchardPreparedPayment>;
  broadcast(
    payment: OrchardPreparedPayment,
    signal: AbortSignal,
  ): Promise<string>;
  clearPrepared(): void;
  quoteCancellation(txid: string): OrchardCancellationQuote;
  cancelPayment(
    quote: OrchardCancellationQuote,
    signal: AbortSignal,
  ): Promise<string>;
  dispose(): void;
};

type OrchardClient = Pick<
  NitoElectrumClient,
  'request' | 'disconnect' | 'broadcastTransaction' | 'keepAliveWhileProving'
>;
type OrchardScanClient = Parameters<typeof readOrchardSnapshot>[0] & {
  readonly verifiedTipToken?: symbol;
};
type OrchardWorker = Pick<CryptoWorkerClient, 'request'>;

type Prepared = {
  payment: OrchardPreparedPayment;
  rawHex: string;
  witnesses: OrchardWitness[];
  snapshot: OrchardChainSnapshot;
  spentPositions: number[];
  spentValueSats: bigint;
  virtualSize: number;
};

type Unsigned = Pick<Prepared, 'snapshot' | 'spentPositions' | 'spentValueSats' | 'virtualSize'> & {
  review: OrchardPaymentQuote;
  command: Extract<CryptoWorkerCommand, { type: 'buildOrchardSpend' }>;
};

type Pending = Prepared & {
  acknowledged: boolean;
  replacement?: {
    txid: string;
    rawHex: string;
    feeSats: bigint;
    acknowledged: boolean;
  };
};

function validateBuild(
  built: CryptoWorkerResultByCommand['buildOrchardSpend'],
  feeSats: bigint,
  spentValueSats: bigint,
  positions: number[],
  virtualSize: number,
) {
  if (
    built.feeSats !== feeSats.toString() ||
    built.spentValueSats !== spentValueSats.toString() ||
    built.spentPositions.join(',') !== positions.join(',') ||
    !Number.isSafeInteger(built.virtualSize) ||
    built.virtualSize <= 0 ||
    built.virtualSize > virtualSize ||
    !/^[a-f0-9]{64}$/u.test(built.txid) ||
    !built.rawTransactionHex.startsWith(ORCHARD_SPEND_HEADER) ||
    built.rawTransactionHex.length > ELECTRUM_MAX_TRANSACTION_HEX_CHARACTERS ||
    built.rawTransactionHex.length % 2 !== 0 ||
    !/^[a-f0-9]+$/u.test(built.rawTransactionHex)
  ) {
    throw new OrchardWalletError('ORCHARD_WORKER_RESPONSE');
  }
}

function parseSats(result: string): bigint {
  if (typeof result !== 'string' || !/^(0|[1-9][0-9]{0,17})$/u.test(result)) {
    throw new OrchardWalletError('ORCHARD_WORKER_RESPONSE');
  }
  const sats = BigInt(result);
  if (sats > MAX_MONEY) throw new OrchardWalletError('ORCHARD_WORKER_RESPONSE');
  return sats;
}

function validateOrchardFee({ rate, automatic }: OrchardFee) {
  if (rate < BigInt(1) || rate > (automatic ? MAX_AUTOMATIC_FEE_RATE : MAX_FEE_RATE)) {
    throw new OrchardWalletError('ORCHARD_FEE');
  }
}

function parseRecipient(address: string, network: NitoNetwork): OrchardRecipient {
  try {
    if (isOrchardRecipient(address, network)) {
      return { orchardRawHex: decodeOrchardAddress(address, network) };
    }
    const script = scriptPubKeyForNitoAddress(address, network);
    return { transparentScriptHex: bytesToHex(script) };
  } catch {
    throw new OrchardWalletError('ORCHARD_RECIPIENT');
  }
}

export function supportsPairedProofs(largestBatch: number): boolean {
  if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') return false;
  const device = navigator as Navigator & { deviceMemory?: number };
  // Two 43-action proofs measured over 3 GiB of renderer memory.
  const memoryNeeded = largestBatch > 32 ? 16 : 8;
  return device.hardwareConcurrency >= 16 && (device.deviceMemory ?? 0) >= memoryNeeded;
}

export function createOrchardWallet(
  worker: OrchardWorker,
  sessionId: string,
  network: NitoNetwork,
  createClient: () => OrchardClient = () => new NitoElectrumClient(undefined, { network }),
  local?: SyncCacheClient,
): OrchardWallet {
  const lifetime = new AbortController();
  let activeChain = false;
  let waitingForTip: AbortController | undefined;
  let activation = new AbortController();
  let cursor: OrchardScanCursor = {};
  let verified: { token: symbol; snapshot: OrchardChainSnapshot } | undefined;
  let scanTail: Promise<void> = Promise.resolve();
  function withSnapshot<T>(
    client: OrchardScanClient,
    signal: AbortSignal,
    use: (snapshot: OrchardChainSnapshot) => T | Promise<T>,
    { reusable, onProgress }: { reusable?: OrchardChainSnapshot; onProgress?: (percent: number) => void } = {},
  ) {
    const current = cursor;
    const task = scanTail.then(async () => {
      signal.throwIfAborted();
      const token = client.verifiedTipToken;
      const completed = current.complete;
      if (completed && current.checkpoint === completed && token && verified?.token === token &&
          verified.snapshot === completed && completed.tip === client.tipHash && completed.height === client.blockHeight) {
        return use(completed);
      }
      if (reusable && completed === reusable && current.checkpoint === completed) return use(reusable);
      verified = undefined;
      const scan = (batch: OrchardBatch) => worker.request({ type: 'scanOrchardBatch', sessionId, ...batch });
      let snapshot: OrchardChainSnapshot;
      try {
        snapshot = local ? await readOrchardSnapshot(client, signal, current, network, scan, onProgress, local)
          : await readOrchardSnapshot(client, signal, current, network, scan, onProgress);
      }
      catch (error) {
        if (!local || !(error instanceof Error) || !('code' in error) || error.code !== 'CACHE_RESCAN') throw error;
        // A missing encrypted page must never be treated as an empty set.
        current.complete = current.checkpoint = undefined;
        signal.throwIfAborted();
        local.discardAnchors();
        snapshot = await readOrchardSnapshot(client, signal, current, network, scan, onProgress, local);
      }
      signal.throwIfAborted();
      if (token && token === client.verifiedTipToken && current === cursor &&
          snapshot.tip === client.tipHash && snapshot.height === client.blockHeight) {
        verified = { token, snapshot };
      }
      return use(snapshot);
    });
    scanTail = task.then(() => undefined, () => undefined);
    return task;
  }
  function snapshotFor(client: OrchardScanClient, signal: AbortSignal, onProgress?: (percent: number) => void) {
    return withSnapshot(client, signal, snapshot => snapshot, { onProgress });
  }
  const mempool = new OrchardMempoolView();
  let observedPayment: string | undefined;
  let absentAt: { id: string; sample: number } | undefined;
  let reservedPositions = new Set<number>();
  let reservedNullifiers = new Set<string>();
  let unsigned: Unsigned | undefined;
  let prepared: Prepared | undefined;
  let pending: Pending | undefined;
  let confirmedReplacement: OrchardBalance['confirmedReplacement'];
  let revision = 0;
  let inFlight = false;
  let lastScan:
    | {
        snapshot: OrchardChainSnapshot;
        result: OrchardChainSnapshot['result'];
      }
    | undefined;

  function spendableNotes(scan: NonNullable<typeof lastScan>) {
    const locked = consolidation.reserved();
    return scan.result.notes.filter(note => !reservedPositions.has(note.position) && !locked.has(note.position))
      .map(({ position, valueSats }) => ({ position, valueSats }));
  }

  function ensureActive() {
    lifetime.signal.throwIfAborted();
    if (!activeChain) throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
  }

  async function waitForVerifiedTip(signal: AbortSignal) {
    // A completed proof can outlive a brief outage. Delay its anchor RPC until
    // the dashboard has authenticated a fresh header or the session locks.
    while (waitingForTip) {
      signal.throwIfAborted();
      const resume = AbortSignal.any([signal, waitingForTip.signal]);
      await new Promise<void>(resolve => resume.addEventListener('abort', () => resolve(), { once: true }));
    }
    signal.throwIfAborted();
    ensureActive();
  }

  async function withClient<T>(
    signal: AbortSignal,
    operation: (client: OrchardClient, signal: AbortSignal) => Promise<T>,
    scope: 'online' | 'consolidation-proof' = 'online',
  ): Promise<T> {
    // A proof uses its own connection and the batch signal. A verified activation
    // rollback or a session change still aborts it through consolidation.reset().
    const linked = AbortSignal.any(scope === 'consolidation-proof'
      ? [lifetime.signal, signal]
      : [lifetime.signal, activation.signal, signal]);
    linked.throwIfAborted();
    const client = createClient();
    const stopPings = scope === 'consolidation-proof' ? client.keepAliveWhileProving() : undefined;
    const disconnect = () => {
      stopPings?.();
      client.disconnect();
    };
    linked.addEventListener('abort', disconnect, { once: true });
    try {
      return await operation(client, linked);
    } finally {
      linked.removeEventListener('abort', disconnect);
      disconnect();
    }
  }

  function clearPrepared() {
    unsigned = undefined;
    prepared = undefined;
    revision += 1;
  }

  type EncodedOutputs = Extract<CryptoWorkerCommand, { type: 'buildOrchardSpend' }>['recipients'];
  let reviewedNotes = new WeakMap<OrchardConsolidationReview, Map<number, string | undefined>>();
  const serialRetries = new WeakSet<OrchardConsolidationReview>();
  async function planConsolidation(snapshot: OrchardChainSnapshot, rate: bigint, recipients?: EncodedOutputs) {
    const notes = spendableNotes({ snapshot, result: snapshot.result });
    const plan = await worker.request({ type: 'planOrchardConsolidation', sessionId, notes, feeRate: rate.toString(), recipients });
    ensureActive();
    const available = new Map(notes.map(n => [n.position, BigInt(n.valueSats)]));
    const positions = new Set<number>();
    for (const batch of plan.batches) {
      let total = ZERO;
      for (const pos of batch.positions) {
        const value = available.get(pos);
        if (value === undefined || positions.has(pos)) throw new OrchardWalletError('ORCHARD_WORKER_RESPONSE');
        positions.add(pos);
        total += value;
      }
      if (batch.positions.length < 2 || batch.positions.length > MAX_ORCHARD_ACTIONS || !Number.isSafeInteger(batch.virtualSize) || batch.virtualSize <= 0 ||
          !Number.isSafeInteger(batch.weight) || batch.weight <= 0 || batch.weight > MAX_STANDARD_TX_WEIGHT ||
          parseSats(batch.feeSats) !== BigInt(batch.virtualSize) * rate ||
          parseSats(batch.amountSats) <= ZERO || total !== BigInt(batch.feeSats) + BigInt(batch.amountSats)) {
        throw new OrchardWalletError('ORCHARD_WORKER_RESPONSE');
      }
    }
    if (!plan.batches.length || plan.before !== notes.length || plan.after !== notes.length - positions.size + plan.batches.length) {
      throw new OrchardWalletError('ORCHARD_WORKER_RESPONSE');
    }
    const review = {
      ...plan, rate, directMaxSats: plan.directMaxSats === null ? null : parseSats(plan.directMaxSats),
      totalFeeSats: plan.batches.reduce((total, b) => total + BigInt(b.feeSats), ZERO),
    };
    reviewedNotes.set(review, new Map(snapshot.result.notes.filter(n => positions.has(n.position)).map(n => [n.position, n.nullifier])));
    return review;
  }
  function checkConsolidationInputs(review: OrchardConsolidationReview, positions: readonly number[], snapshot: OrchardChainSnapshot) {
    const originals = reviewedNotes.get(review);
    const notes = new Map(snapshot.result.notes.map(n => [n.position, n]));
    if (positions.some(pos => !notes.has(pos) || notes.get(pos)?.nullifier !== originals?.get(pos) || reservedPositions.has(pos))) {
      throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
    }
  }

  const consolidation = new OrchardConsolidation({
    check(review) {
      ensureActive();
      if (pending || inFlight) throw new OrchardWalletError('ORCHARD_BUSY');
      if (!reviewedNotes.has(review)) throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
    },
    async withPreparation(review, signal, remaining, prepare) {
      clearPrepared();
      await withClient(signal, async (client, linked) => {
        const address = await worker.request({ type: 'deriveOrchardAddress', sessionId, index: 0, network, internal: true });
        linked.throwIfAborted();
        const orchardRawHex = decodeOrchardAddress(address.address, network);
        const group = crypto.randomUUID();
        const largestBatch = review.batches.reduce((max, batch) => Math.max(max, batch.positions.length), 0);
        const paired = remaining > 1 && !serialRetries.has(review) && supportsPairedProofs(largestBatch)
          && await worker.request({ type: 'openConsolidationProvers', sessionId, group });
        let reusable: OrchardChainSnapshot | undefined;
        try {
          await prepare(paired ? 2 : 1, batch => withSnapshot(client, linked, async snapshot => {
            reusable = snapshot;
            checkConsolidationInputs(review, batch.positions, snapshot);
            const witnesses = await worker.request({ type: 'getOrchardWitnesses', sessionId, positions: batch.positions, expectedRoot: snapshot.expectedRoot });
            return async (slot, onStage) => {
              linked.throwIfAborted();
              onStage('proving', 0);
              const built = await worker.request({ type: 'buildOrchardSpend', sessionId, consolidation: true, witnesses,
                ...(paired && { prover: { group, slot } }), expectedRoot: snapshot.expectedRoot,
                feeRate: review.rate.toString(), feeSats: batch.feeSats, recipients: [{ orchardRawHex, amountSats: batch.amountSats }] },
                percent => onStage('proving', percent));
              linked.throwIfAborted();
              onStage('verifying');
              const fee = BigInt(batch.feeSats);
              validateBuild(built, fee, BigInt(batch.amountSats) + fee, batch.positions, batch.virtualSize);
              if (built.virtualSize !== batch.virtualSize) throw new OrchardWalletError('ORCHARD_WORKER_RESPONSE');
              await waitForVerifiedTip(linked);
              await assertOrchardAnchor(client, snapshot.height, snapshot.tip, linked);
              linked.throwIfAborted();
              checkConsolidationInputs(review, batch.positions, lastScan && lastScan.snapshot.height >= snapshot.height ? lastScan.snapshot : snapshot);
              return { rawHex: built.rawTransactionHex, txid: built.txid, anchorHeight: snapshot.height, anchorHash: snapshot.tip };
            };
          }, { reusable }));
        } catch (error) {
          if (paired) serialRetries.add(review);
          throw error;
        } finally {
          if (paired && !linked.aborted) {
            await worker.request({ type: 'closeConsolidationProvers', sessionId, group });
          }
        }
      }, 'consolidation-proof');
    },
    async withBroadcaster(review, submissions, signal, submit) {
      await withClient(signal, async (client, linked) => {
        const anchors = new Map(submissions.map(({ signed }) => [signed.anchorHash, signed.anchorHeight]));
        try {
          for (const [hash, height] of anchors) await assertOrchardAnchor(client, height, hash, linked);
        } catch (error) {
          if (error instanceof OrchardAnchorChangedError) throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
          throw error;
        }
        if (!lastScan) throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
        for (const { index, retry } of submissions) {
          if (!retry) checkConsolidationInputs(review, review.batches[index].positions, lastScan.snapshot);
        }
        await submit(async signed => {
          linked.throwIfAborted();
          await client.broadcastTransaction(signed.rawHex, signed.txid);
        });
      });
    },
  });

  function quoteCancellation(txid: string): OrchardCancellationQuote {
    ensureActive();
    if (
      !pending?.acknowledged ||
      pending.payment.txid !== txid ||
      pending.replacement?.acknowledged
    )
      throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
    // Core Wallet uses an incremental relay margin of 5 nitoshis per policy vbyte.
    const feeSats =
      pending.payment.feeSats + BigInt(pending.virtualSize) * BigInt(5);
    if (
      feeSats >= pending.spentValueSats ||
      feeSats > MAX_FEE_RATE * BigInt(pending.virtualSize)
    )
      throw new OrchardWalletError('ORCHARD_FEE');
    return {
      replacesTxid: txid,
      originalFeeSats: pending.payment.feeSats,
      feeSats,
    };
  }

  return {
    consolidation,
    async quoteConsolidation(fee) {
      ensureActive();
      validateOrchardFee(fee);
      if (!lastScan) throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
      if (inFlight || pending || consolidation.getSnapshot()?.running) throw new OrchardWalletError('ORCHARD_BUSY');
      return planConsolidation(lastScan.snapshot, fee.rate);
    },
    setChainTip(height, reason) {
      const wave = consolidation.getSnapshot();
      const active = orchardWalletActive(network, height);
      if (!active) {
        verified = undefined;
        // A temporary disconnect keeps only local scan data. The next socket
        // must still check the index, header and root before showing funds.
        if (reason !== 'connection-lost' || height !== undefined) cursor = {};
      }
      const suspend = height === undefined && reason === 'connection-lost' &&
        Boolean(wave?.running || wave?.batches.some(batch => batch.status === 'signed' || batch.txid));
      if (active === activeChain && suspend === Boolean(waitingForTip)) return;
      activeChain = active;
      waitingForTip?.abort();
      waitingForTip = undefined;
      if (active) {
        activation = new AbortController();
        return;
      }
      activation.abort();
      clearPrepared();
      lastScan = undefined;
      // A transport failure revokes spending until the wallet resyncs. Only a
      // started consolidation can survive it, in this unlocked session alone.
      if (suspend) {
        waitingForTip = new AbortController();
        return;
      }
      consolidation.reset();
      reviewedNotes = new WeakMap();
    },
    async sync(signal, sharedClient, onProgress) {
      ensureActive();
      const scan = async (client: OrchardScanClient, linked: AbortSignal) => {
        const snapshot = await snapshotFor(client, linked, onProgress);
        linked.throwIfAborted();
        const result = snapshot.result;
        lastScan = { snapshot, result };
        if (
          pending?.replacement &&
          snapshot.includedTxids.has(pending.replacement.txid)
        ) {
          confirmedReplacement = {
            txid: pending.replacement.txid,
            replacementOf: pending.payment.txid,
          };
          pending = undefined;
        } else if (
          pending &&
          snapshot.includedTxids.has(pending.payment.txid)
        ) {
          pending = undefined;
        }
        const records = await mempool.update(client, snapshot.tip, actions =>
          worker.request({ type: 'scanMempoolOrchardNotes', sessionId, actions }), linked,
          !!pending?.acknowledged || !!consolidation.getSnapshot()?.batches.some(b => b.txid && b.status !== 'confirmed'))
          .catch(() => undefined);
        linked.throwIfAborted();
        const inputs = new Map(result.notes.map(n => [n.nullifier, n]));
        const occupied = new Set<number>();
        const notes: PendingOrchardNote[] = [];
        let incoming = ZERO;
        let spent = ZERO;
        if (records) {
          reservedNullifiers = new Set();
          for (const [txid, effects] of records) {
            if (snapshot.includedTxids.has(txid)) continue;
            for (const receipt of effects.notes) {
              notes.push(receipt);
              incoming += receipt.valueSats;
            }
            for (const nf of effects.nullifiers) {
              const note = inputs.get(nf);
              if (note && !occupied.has(note.position)) {
                spent += parseSats(note.valueSats);
                occupied.add(note.position);
                reservedNullifiers.add(nf);
              }
            }
          }
          if (pending) {
            const id = pending.replacement?.acknowledged ? pending.replacement.txid : pending.payment.txid;
            if (records.has(id)) {
              observedPayment = id;
              absentAt = undefined;
            } else if (pending.acknowledged) {
              if (absentAt?.id !== id || mempool.sample < absentAt.sample) {
                absentAt = { id, sample: mempool.sample };
              }
              // One cycle may already be in flight at broadcast acknowledgment.
              const absent = mempool.sample >= absentAt.sample + 2;
              if (records.has(pending.payment.txid)) {
                if (absent) pending.replacement = undefined;
              } else if (absent || observedPayment === id || pending.spentPositions.some(p => occupied.has(p))) {
                pending = undefined;
                observedPayment = undefined;
                absentAt = undefined;
              }
            }
          }
        }
        if (!records) {
          for (const note of result.notes) {
            if (note.nullifier && reservedNullifiers.has(note.nullifier)) occupied.add(note.position);
          }
        }
        reservedPositions = occupied;
        consolidation.observe(snapshot, records, mempool.sample, occupied);
        const reserved = new Set([...occupied, ...consolidation.reserved(), ...(pending?.spentPositions ?? [])]);
        const availableNotes = result.notes
          .filter((note) => !reserved.has(note.position))
          .map((note) => {
            const origin = snapshot.origins.get(note.position);
            if (!origin)
              throw new OrchardWalletError('ORCHARD_WORKER_RESPONSE');
            return {
              ...origin,
              position: note.position,
              valueSats: parseSats(note.valueSats),
            };
          });
        return {
          availableNotes,
          tip: snapshot.tip,
          confirmedTxids: snapshot.includedTxids,
          confirmedReplacement,
          mempool: records && mempool.revision ? {
            revision: mempool.revision,
            notes, incoming, reserved: spent,
            localPaymentObserved: !!pending && (records.has(pending.payment.txid) ||
              (!!pending.replacement && records.has(pending.replacement.txid))),
            awaitingObservation: !!pending?.acknowledged && absentAt?.id ===
              (pending.replacement?.txid ?? pending.payment.txid),
          } : undefined,
          confirmedSats: parseSats(result.confirmedSats),
          consolidationFees: {
            unobserved: consolidation.unobservedFees(snapshot.includedTxids, records),
            totalPending: consolidation.unobservedFees(snapshot.includedTxids),
          },
          pendingOutgoingSats: pending
            ? pending.replacement?.acknowledged
              ? pending.replacement.feeSats
              : pending.payment.amountSats + pending.payment.feeSats
            : ZERO,
          pendingReceipt: pending?.acknowledged
            ? pending.replacement?.acknowledged
              ? {
                  txid: pending.replacement.txid,
                  replacementOf: pending.payment.txid,
                }
              : { txid: pending.payment.txid }
            : undefined,
          retryablePayment:
            pending && !pending.acknowledged ? pending.payment : undefined,
          usedIndices: result.usedIndices,
          height: snapshot.height,
        };
      };
      if (!sharedClient) return withClient(signal, scan);
      const linked = AbortSignal.any([lifetime.signal, activation.signal, signal]);
      linked.throwIfAborted();
      return scan(sharedClient, linked);
    },
    async deriveAddress(index) {
      ensureActive();
      const receiver = await worker.request({
        type: 'deriveOrchardAddress', network,
        sessionId,
        index,
      });
      ensureActive();
      decodeOrchardAddress(receiver.address, network);
      return receiver;
    },
    async quoteMaxAmount(outputs, targetIndex, fee) {
      ensureActive();
      if (inFlight || consolidation.getSnapshot()?.running) throw new OrchardWalletError('ORCHARD_BUSY');
      if (pending) throw new OrchardWalletError('ORCHARD_PENDING');
      const scan = lastScan;
      if (!scan) throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
      if (!Number.isInteger(targetIndex) || !outputs[targetIndex] || outputs.length > 20) throw new OrchardWalletError('ORCHARD_RECIPIENT');
      validateOrchardFee(fee);
      const recipients = outputs.map(({ address, amountSats }, index) => {
        if (index !== targetIndex && (amountSats <= ZERO || amountSats > MAX_MONEY)) throw new OrchardWalletError('ORCHARD_AMOUNT');
        return { ...parseRecipient(address.trim(), network), amountSats: index === targetIndex ? '0' : amountSats.toString() };
      });
      const notes = spendableNotes(scan);
      const quote = await worker.request({
        type: 'quoteScannedOrchardNotes', sessionId, notes,
        recipients, maxRecipientIndex: targetIndex, feeRate: fee.rate.toString(),
      });
      ensureActive();
      if (scan.snapshot !== lastScan?.snapshot || pending || consolidation.getSnapshot()?.running) {
        throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
      }
      const currentNotes = spendableNotes(lastScan);
      if (currentNotes.length !== notes.length || currentNotes.some((note, i) => note.position !== notes[i].position || note.valueSats !== notes[i].valueSats)) {
        throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
      }
      const maximum = parseSats(quote.maxAmountSats ?? '');
      const fixed = recipients.reduce((sum, output) => sum + BigInt(output.amountSats), ZERO);
      const feeSats = parseSats(quote.feeSats);
      const selected = new Set(quote.spentPositions);
      const used = notes.filter(note => selected.has(note.position));
      const spentValue = used.reduce((sum, note) => sum + BigInt(note.valueSats), ZERO);
      if (
        used.length === 0 || used.length !== quote.spentPositions.length || used.length > MAX_ORCHARD_ACTIONS ||
        spentValue !== parseSats(quote.spentValueSats) ||
        maximum === ZERO || !Number.isSafeInteger(quote.virtualSize) || quote.virtualSize <= 0 ||
        feeSats !== BigInt(quote.virtualSize) * fee.rate ||
        maximum + fixed + feeSats !== spentValue
      ) {
        throw new OrchardWalletError('ORCHARD_WORKER_RESPONSE');
      }
      if (used.length === MAX_ORCHARD_ACTIONS && notes.length > used.length) {
        const remainingSats = notes.reduce((sum, note) => selected.has(note.position) ? sum : sum + BigInt(note.valueSats), ZERO);
        return { amountSats: maximum, noteLimit: { usedNotes: used.length, remainingSats } };
      }
      return { amountSats: maximum };
    },
    async preview(outputs, { rate: feeRate, automatic }, signal) {
      ensureActive();
      if (inFlight || consolidation.getSnapshot()?.running) throw new OrchardWalletError('ORCHARD_BUSY');
      if (pending) throw new OrchardWalletError('ORCHARD_PENDING');
      if (!outputs.length || outputs.length > 20) throw new OrchardWalletError('ORCHARD_RECIPIENT');
      const recipients = outputs.map(({ address, amountSats }) => {
        if (amountSats <= ZERO || amountSats > MAX_MONEY) throw new OrchardWalletError('ORCHARD_AMOUNT');
        return Object.freeze({ address: address.trim(), amountSats });
      });
      const amountSats = recipients.reduce((sum, r) => sum + r.amountSats, ZERO);
      if (amountSats > MAX_MONEY) throw new OrchardWalletError('ORCHARD_AMOUNT');
      const encoded = recipients.map(r => ({ ...parseRecipient(r.address, network), amountSats: r.amountSats.toString() }));
      validateOrchardFee({ rate: feeRate, automatic });
      clearPrepared();
      const operation = revision;
      inFlight = true;
      try {
        return await withClient(signal, async (client, linked) => {
          const snapshot = await snapshotFor(client, linked);
          linked.throwIfAborted();
          const notes = spendableNotes({ snapshot, result: snapshot.result });
          const quote = await worker.request({
            type: 'quoteScannedOrchardNotes', sessionId, recipients: encoded,
            notes, feeRate: feeRate.toString(),
          }).catch(async (error: unknown) => {
            if (notes.length > MAX_ORCHARD_ACTIONS && error instanceof Error && 'code' in error && error.code === 'INSUFFICIENT_FUNDS') {
              const review = await planConsolidation(snapshot, feeRate, encoded);
              linked.throwIfAborted();
              throw new OrchardConsolidationRequired(review);
            }
            throw error;
          });
          const witnesses = await worker.request({
            type: 'getOrchardWitnesses', sessionId, expectedRoot: snapshot.expectedRoot, positions: quote.spentPositions,
          });
          linked.throwIfAborted();
          const feeSats = parseSats(quote.feeSats);
          const spentValueSats = parseSats(quote.spentValueSats);
          if (
            !Number.isSafeInteger(quote.virtualSize) ||
            quote.virtualSize <= 0 ||
            feeSats !== BigInt(quote.virtualSize) * feeRate ||
            spentValueSats < amountSats + feeSats
          )
            throw new OrchardWalletError('ORCHARD_WORKER_RESPONSE');
          if (operation !== revision)
            throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
          if (quote.spentPositions.some(p => reservedPositions.has(p))) {
            throw new OrchardWalletError('ORCHARD_PENDING');
          }
          const review = Object.freeze({ recipients: Object.freeze(recipients), amountSats, feeRate, feeSats });
          unsigned = {
            review, snapshot, spentValueSats,
            spentPositions: quote.spentPositions,
            virtualSize: quote.virtualSize,
            command: {
              type: 'buildOrchardSpend', sessionId, expectedRoot: snapshot.expectedRoot, witnesses, recipients: encoded,
              feeSats: quote.feeSats, feeRate: feeRate.toString(),
            },
          };
          return review;
        });
      } finally {
        inFlight = false;
      }
    },
    async sign(review, signal) {
      ensureActive();
      if (inFlight || consolidation.getSnapshot()?.running) throw new OrchardWalletError('ORCHARD_BUSY');
      const draft = unsigned;
      if (!draft || draft.review !== review) throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
      const linked = AbortSignal.any([lifetime.signal, activation.signal, signal]);
      const checkDraft = () => {
        linked.throwIfAborted();
        if (draft !== unsigned) throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
        const locked = consolidation.reserved();
        if (pending || draft.spentPositions.some(position => reservedPositions.has(position) || locked.has(position))) {
          throw new OrchardWalletError('ORCHARD_PENDING');
        }
        const scan = lastScan;
        if (scan && scan.snapshot !== draft.snapshot && scan.snapshot.height >= draft.snapshot.height) {
          const changedTip = scan.snapshot.height === draft.snapshot.height && scan.snapshot.tip !== draft.snapshot.tip;
          const missingNote = draft.spentPositions.some(position => !scan.result.notes.some(note => note.position === position));
          if (changedTip || missingNote) throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
        }
      };
      checkDraft();
      inFlight = true;
      try {
        await withClient(linked, (client, active) =>
          assertOrchardAnchor(client, draft.snapshot.height, draft.snapshot.tip, active));
        checkDraft();
        const built = await worker.request(draft.command);
        checkDraft();
        validateBuild(built, review.feeSats, draft.spentValueSats, draft.spentPositions, draft.virtualSize);
        const payment = Object.freeze({ ...review, txid: built.txid });
        prepared = {
          payment, rawHex: built.rawTransactionHex,
          snapshot: draft.snapshot, spentPositions: draft.spentPositions,
          spentValueSats: draft.spentValueSats, virtualSize: draft.virtualSize,
          witnesses: draft.command.witnesses,
        };
        unsigned = undefined;
        return payment;
      } finally {
        inFlight = false;
      }
    },
    async broadcast(payment, signal) {
      ensureActive();
      if (inFlight || consolidation.getSnapshot()?.running) throw new OrchardWalletError('ORCHARD_BUSY');
      const selected = pending ?? prepared;
      if (!selected || payment !== selected.payment) {
        throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
      }
      inFlight = true;
      try {
        return await withClient(signal, async (client, linked) => {
          // A normal new block does not invalidate an older active anchor.
          // Core still decides whether its nullifiers are spendable at admission.
          try {
            await assertOrchardAnchor(
              client,
              selected.snapshot.height,
              selected.snapshot.tip,
              linked,
            );
          } catch (error) {
            if (!(error instanceof OrchardAnchorChangedError)) throw error;
            clearPrepared();
            throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
          }
          if (selected !== (pending ?? prepared)) {
            throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
          }
          linked.throwIfAborted();
          // A lost response may still mean acceptance. Retain the exact payload
          // for retries and leave the funds reserved until confirmed.
          const submission = { ...selected, acknowledged: false };
          pending = submission;
          clearPrepared();
          const txid = await client.broadcastTransaction(
            selected.rawHex,
            selected.payment.txid,
          );
          submission.acknowledged = true;
          return txid;
        });
      } finally {
        inFlight = false;
      }
    },
    clearPrepared,
    quoteCancellation,
    async cancelPayment(quote, signal) {
      ensureActive();
      if (inFlight) throw new OrchardWalletError('ORCHARD_BUSY');
      const original = pending;
      const terms = quoteCancellation(quote.replacesTxid);
      if (
        !original ||
        quote.feeSats !== terms.feeSats ||
        quote.originalFeeSats !== terms.originalFeeSats
      )
        throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
      inFlight = true;
      try {
        return await withClient(signal, async (client, linked) => {
          const checkOriginal = async () => {
            const current = await snapshotFor(client, linked);
            if (
              original.replacement &&
              current.includedTxids.has(original.replacement.txid)
            )
              return true;
            if (
              pending !== original ||
              current.includedTxids.has(original.payment.txid)
            )
              throw new OrchardWalletError('ORCHARD_PREPARED_STALE');
            await assertOrchardAnchor(
              client,
              original.snapshot.height,
              original.snapshot.tip,
              linked,
            );
            return false;
          };
          if (await checkOriginal()) return original.replacement!.txid;
          if (!original.replacement) {
            const { address } = await worker.request({
              type: 'deriveOrchardAddress', network,
              sessionId,
              index: 0,
              internal: true,
            });
            linked.throwIfAborted();
            const built = await worker.request({
              type: 'buildOrchardSpend',
              sessionId,
              recipients: [{
                orchardRawHex: decodeOrchardAddress(address, network),
                amountSats: (original.spentValueSats - terms.feeSats).toString(),
              }],
              feeSats: terms.feeSats.toString(),
              expectedRoot: original.snapshot.expectedRoot,
              witnesses: original.witnesses,
            });
            validateBuild(
              built,
              terms.feeSats,
              original.spentValueSats,
              original.spentPositions,
              original.virtualSize,
            );
            if (
              built.txid === original.payment.txid ||
              !built.rawTransactionHex.startsWith(ORCHARD_SPEND_HEADER + '00')
            ) {
              throw new OrchardWalletError('ORCHARD_WORKER_RESPONSE');
            }
            await checkOriginal();
            original.replacement = {
              txid: built.txid,
              rawHex: built.rawTransactionHex,
              feeSats: terms.feeSats,
              acknowledged: false,
            };
          }
          linked.throwIfAborted();
          const replacement = original.replacement;
          const txid = await client.broadcastTransaction(
            replacement.rawHex,
            replacement.txid,
          );
          replacement.acknowledged = true;
          return txid;
        });
      } finally {
        inFlight = false;
      }
    },
    dispose() {
      lifetime.abort();
      cursor = {};
      verified = undefined;
      consolidation.reset();
      clearPrepared();
      pending = undefined;
      confirmedReplacement = undefined;
      lastScan = undefined;
    },
  };
}
