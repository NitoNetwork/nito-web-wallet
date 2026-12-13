import { beginOrchardWork } from '../crypto/orchardThreadSettings';
import type { CryptoWorkerResultByCommand } from '../crypto/workerProtocol';
import type { OrchardChainSnapshot } from '../network/orchardCompact';

type Plan = CryptoWorkerResultByCommand['planOrchardConsolidation'];
export type ConsolidationBatch = Plan['batches'][number];
export type OrchardConsolidationReview = Omit<Plan, 'directMaxSats'> & {
  rate: bigint; totalFeeSats: bigint; directMaxSats: bigint | null;
};
export class OrchardConsolidationRequired extends Error {
  constructor(readonly review: OrchardConsolidationReview) { super('ORCHARD_CONSOLIDATION_REQUIRED'); }
}

type BuildStage = 'checkingNotes' | 'proving' | 'verifying';
type BatchStatus = BuildStage | 'ready' | 'signed' | 'broadcasting' | 'unknown' | 'sent' | 'mempool' | 'confirmed' | 'conflict' | 'dropped';
type BatchState = { status: BatchStatus; proofPercent?: number; txid?: string; height?: number };
export type OrchardWave = {
  draftKey?: string;
  review: OrchardConsolidationReview;
  batches: BatchState[];
  running: false | 'preparing' | 'broadcasting';
};
type Signed = { rawHex: string; txid: string; anchorHeight: number; anchorHash: string };
type Submission = { index: number; signed: Signed; retry: boolean };
type Progress = (stage: BuildStage, proofPercent?: number) => void;
type Build = (slot: number, onStage: Progress) => Promise<Signed>;
type ReadInputs = (batch: ConsolidationBatch) => Promise<Build>;
type Actions = {
  withPreparation: (review: OrchardConsolidationReview, signal: AbortSignal, remaining: number,
    prepare: (parallelism: 1 | 2, readInputs: ReadInputs) => Promise<void>) => Promise<void>;
  withBroadcaster: (review: OrchardConsolidationReview, submissions: readonly Submission[], signal: AbortSignal,
    submit: (send: (signed: Signed) => Promise<void>) => Promise<void>) => Promise<void>;
  check: (review: OrchardConsolidationReview) => void;
};

// Only this unlocked session holds proofs, reservations and per-transaction progress.
export class OrchardConsolidation {
  private wave?: OrchardWave;
  private signed = new Map<number, Signed>();
  private absent = new Map<number, number>();
  private listeners = new Set<() => void>();
  private controller?: AbortController;
  constructor(private readonly actions: Actions) {}

  getSnapshot = () => this.wave;
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  private publish(wave?: OrchardWave) {
    this.wave = wave;
    for (const fn of this.listeners) fn();
  }
  private update(index: number, entry: BatchState) {
    const wave = this.wave;
    if (!wave) return;
    const batches = wave.batches.slice();
    batches[index] = entry;
    this.publish({ ...wave, batches });
  }
  show(review: OrchardConsolidationReview, draftKey?: string) {
    this.actions.check(review);
    if (this.wave && !this.dismissible()) throw new Error('ORCHARD_PENDING');
    this.reset();
    this.publish({ review, draftKey, running: false, batches: review.batches.map(() => ({ status: 'ready' })) });
  }
  dismissible() {
    return !this.wave?.running && !this.wave?.batches.some(b =>
      b.txid && b.status !== 'confirmed' && b.status !== 'conflict' && b.status !== 'dropped');
  }
  dismiss() { if (this.dismissible()) this.reset(); }
  reset() {
    this.controller?.abort();
    this.controller = undefined;
    this.signed.clear();
    this.absent.clear();
    this.publish();
  }
  reserved() {
    const positions = new Set<number>();
    this.wave?.batches.forEach((batch, index) => {
      if (batch.status !== 'confirmed' && batch.status !== 'conflict' && (this.wave?.running || batch.status === 'signed' || batch.txid)) {
        for (const pos of this.wave!.review.batches[index].positions) positions.add(pos);
      }
    });
    return positions;
  }
  private async run(review: OrchardConsolidationReview, phase: 'preparing' | 'broadcasting', action: (signal: AbortSignal) => Promise<void>) {
    this.actions.check(review);
    if (this.wave?.review !== review || this.wave.running) throw new Error('ORCHARD_PREPARED_STALE');
    const controller = new AbortController();
    this.controller = controller;
    const work = phase === 'preparing' ? beginOrchardWork() : undefined;
    this.publish({ ...this.wave, running: phase });
    try {
      await action(controller.signal);
    } finally {
      work?.finish();
      if (this.controller === controller) {
        this.controller = undefined;
        if (this.wave) this.publish({ ...this.wave, running: false });
      }
    }
  }

  prepare(review: OrchardConsolidationReview) {
    return this.run(review, 'preparing', async signal => {
      if (this.wave!.batches.some(b => b.txid)) throw new Error('ORCHARD_PREPARED_STALE');
      const indices = review.batches.map((_, index) => index).filter(index => !this.signed.has(index));
      if (!indices.length) return;
      await this.actions.withPreparation(review, signal, indices.length, async (parallelism, readInputs) => {
        const read = (index: number) => readInputs(review.batches[index]).then(
          build => ({ ok: true as const, build }), error => ({ ok: false as const, error }),
        );
        let ahead: ReturnType<typeof read> | undefined;
        for (let start = 0; start < indices.length; start += parallelism) {
          signal.throwIfAborted();
          const group = indices.slice(start, start + parallelism);
          const work = group.map(async (index, slot) => {
            const report: Progress = (stage, proofPercent) => {
              if (!signal.aborted) this.update(index, { status: stage, proofPercent });
            };
            report('checkingNotes');
            try {
              const input = await (slot === 0 && ahead ? ahead : read(index));
              if (!input.ok) throw input.error;
              signal.throwIfAborted();
              const signed = await input.build(slot, report);
              signal.throwIfAborted();
              this.signed.set(index, signed);
              this.update(index, { status: 'signed' });
            } catch (error) {
              if (!signal.aborted) this.update(index, { status: 'ready' });
              throw error;
            }
          });
          // Fetch at most one extra set of witnesses while this group proves.
          const next = indices[start + group.length];
          ahead = next === undefined ? undefined : read(next);
          const outcomes = await Promise.allSettled(work);
          const failure = outcomes.find(result => result.status === 'rejected');
          if (failure) {
            await ahead;
            throw failure.reason;
          }
        }
      });
    });
  }

  broadcast(review: OrchardConsolidationReview) {
    return this.run(review, 'broadcasting', async signal => {
      if (this.signed.size !== review.batches.length) throw new Error('ORCHARD_PREPARED_STALE');
      const submissions: Submission[] = [];
      this.wave!.batches.forEach((entry, index) => {
        if (entry.status === 'signed' || entry.status === 'unknown' || entry.status === 'dropped') {
          submissions.push({ index, signed: this.signed.get(index)!, retry: Boolean(entry.txid) });
        }
      });
      if (!submissions.length) return;
      await this.actions.withBroadcaster(review, submissions, signal, async send => {
        let firstError: PromiseRejectedResult | undefined;
        const submit = async ({ index, signed }: Submission) => {
          signal.throwIfAborted();
          const current = this.wave!.batches[index].status;
          if (current !== 'signed' && current !== 'unknown' && current !== 'dropped') return;
          this.update(index, { status: 'broadcasting', txid: signed.txid });
          try {
            await send(signed);
            signal.throwIfAborted();
            if (this.wave!.batches[index].status === 'broadcasting') {
              this.update(index, { status: 'sent', txid: signed.txid });
            }
            this.absent.delete(index);
          } catch (error) {
            if (!signal.aborted && this.wave!.batches[index].status === 'broadcasting') {
              this.update(index, { status: 'unknown', txid: signed.txid });
              throw error;
            }
            signal.throwIfAborted();
          }
        };
        // One connection, independent transactions. Bound outstanding RPCs even for a large wallet.
        const maxInFlight = 3;
        for (let start = 0; start < submissions.length; start += maxInFlight) {
          signal.throwIfAborted();
          const results = await Promise.allSettled(submissions.slice(start, start + maxInFlight).map(submit));
          firstError ??= results.find(result => result.status === 'rejected');
        }
        if (firstError) throw firstError.reason;
      });
    });
  }
  observe(snapshot: OrchardChainSnapshot, mempool: ReadonlyMap<string, unknown> | undefined, sample: number, occupied: Set<number>) {
    const wave = this.wave;
    if (!wave) return;
    const available = new Set(snapshot.result.notes.map(n => n.position));
    const heights = new Map<string, number>();
    for (const { txid, height } of snapshot.origins.values()) heights.set(txid, height);
    wave.batches.forEach((entry, index) => {
      if (!entry.txid) return;
      // The current chain is authoritative immediately after a reorg. Keep the
      // inputs reserved while Electrum refreshes its mempool view.
      let status: BatchStatus = entry.status === 'confirmed' || (entry.status === 'mempool' && mempool)
        ? 'sent' : entry.status;
      if (snapshot.includedTxids.has(entry.txid)) status = 'confirmed';
      else if (mempool?.has(entry.txid)) status = 'mempool';
      else if (mempool && entry.status !== 'broadcasting') {
        const first = this.absent.get(index);
        if (first === undefined || sample < first) this.absent.set(index, sample);
        else if (sample >= first + 2) {
          const inputs = wave.review.batches[index].positions;
          status = inputs.some(p => !available.has(p) || occupied.has(p)) ? 'conflict' : 'dropped';
        }
      }
      if (snapshot.includedTxids.has(entry.txid) || mempool?.has(entry.txid)) this.absent.delete(index);
      const height = status === 'confirmed' ? heights.get(entry.txid) : undefined;
      if (status !== entry.status || height !== entry.height) this.update(index, { ...entry, status, height });
    });
  }
  unobservedFees(included: ReadonlySet<string>, observed?: ReadonlyMap<string, unknown>) {
    return this.wave?.batches.reduce((sum, entry, i) =>
      entry.txid && entry.status !== 'conflict' && entry.status !== 'dropped' && !included.has(entry.txid) && !observed?.has(entry.txid)
        ? sum + BigInt(this.wave!.review.batches[i].feeSats) : sum, BigInt(0)) ?? BigInt(0);
  }
}
