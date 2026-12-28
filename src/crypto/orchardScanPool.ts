// oxlint-disable-next-line import/default -- Vite bundles each nested worker separately.
import ScanWorker from './orchard-scan.worker?worker';
import type { ScanJob } from './orchard-scan.worker';
import type { OrchardBatch, OrchardBatchResult } from '../network/orchardCompact';
import { SCAN_MATCH_BYTES, SCAN_RECORD_BYTES, type NitoWasmCrypto } from './wasmAbi';
import { MAX_ORCHARD_THREADS } from './orchardThreads';
import type { LocalSyncCache } from './localSyncCache';
import { NitoCryptoError } from './wasmAbi';

function runLane(worker: Worker, job: ScanJob, signal: AbortSignal): Promise<Uint8Array> {
  const expected = job.actions.length / SCAN_RECORD_BYTES * SCAN_MATCH_BYTES;
  const { port1, port2 } = new MessageChannel();
  return new Promise<Uint8Array>((resolve, reject) => {
    const fail = () => {
      cleanup();
      reject(new Error('Orchard scan worker unavailable.'));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', fail);
      worker.onerror = null;
      worker.onmessageerror = null;
      port1.close();
    };
    const timer = setTimeout(fail, 15_000);
    worker.onerror = fail;
    worker.onmessageerror = fail;
    port1.onmessageerror = fail;
    signal.addEventListener('abort', fail, { once: true });
    port1.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (!(data instanceof Uint8Array) || data.length !== expected) return fail();
      cleanup();
      resolve(data);
    };
    try {
      signal.throwIfAborted();
      worker.postMessage(job, [port2, job.actions.buffer, ...(job.init ? [job.init.context.buffer] : [])]);
    } catch {
      port2.close();
      if (job.init?.context.byteLength) job.init.context.fill(0);
      fail();
    }
  });
}

export class OrchardScanPool {
  private workers: Worker[] = [];
  private queue = Promise.resolve();
  private idle?: ReturnType<typeof setTimeout>;
  private jobs = new AbortController();
  private failed = false;

  constructor(private readonly signal: AbortSignal) {
    signal.addEventListener('abort', () => this.stop(), { once: true });
  }

  private stop() {
    clearTimeout(this.idle);
    this.jobs.abort();
    this.jobs = new AbortController();
    for (const worker of this.workers) worker.terminate();
    this.workers = [];
  }

  // Another scan may be requested after a header change while a batch is
  // decrypting. Keep commits in request order, just like the serial reader.
  scan(reader: NitoWasmCrypto, module: WebAssembly.Module, batch: OrchardBatch, budget: number, cache?: LocalSyncCache): Promise<OrchardBatchResult> {
    const next = this.queue.then(() => this.run(reader, module, batch, budget, cache));
    this.queue = next.then(() => {}, () => {});
    return next;
  }

  private async run(reader: NitoWasmCrypto, module: WebAssembly.Module, batch: OrchardBatch, budget: number, cache?: LocalSyncCache) {
    this.signal.throwIfAborted();
    clearTimeout(this.idle);
    const count = batch.actions.length / SCAN_RECORD_BYTES;
    if (!Number.isInteger(count) || count > 512 || !Number.isSafeInteger(batch.start) ||
        batch.start < 0 || batch.start + count > 2 ** 32) throw new Error('Invalid scan range.');
    // Count the local reader in the limit. Small continuations don't need
    // extra workers. Grow gradually as the adaptive batch size increases.
    const limit = Number.isSafeInteger(budget) && budget > 0 ? Math.min(MAX_ORCHARD_THREADS, budget) : 1;
    const lanes = this.failed || typeof Worker === 'undefined' || count < 16
      ? 1 : Math.min(limit, Math.max(2, Math.floor(count / 16)));
    while (this.workers.length >= limit) this.workers.pop()!.terminate();
    let matches: Uint8Array | undefined;
    try {
      if (lanes > 1) {
        try {
          matches = await this.decrypt(reader, module, batch, count, lanes);
        } catch {
          this.signal.throwIfAborted();
          this.failed = true;
          // The tree is untouched. Re-run the entire batch on the original
          // reader. Never retry a failed commit or root verification.
        }
      }
      this.signal.throwIfAborted();
      if (batch.reset) cache?.resetReader();
      else if (count && cache?.needsPages) {
        matches ??= reader.trialDecrypt(batch.start, batch.actions);
        try {
          await cache.hydrate(reader, batch.actions, matches);
        } catch {
          throw new NitoCryptoError('CACHE_RESCAN', 'Cannot resume local scan.');
        }
        this.signal.throwIfAborted();
      }
      return reader.scanBatch(batch, matches);
    } catch (error) {
      this.stop();
      throw error;
    } finally {
      matches?.fill(0);
      if (batch.summarize) this.stop();
      else if (this.workers.length) this.idle = setTimeout(() => this.stop(), 5_000);
    }
  }

  private async decrypt(reader: NitoWasmCrypto, module: WebAssembly.Module, batch: OrchardBatch, count: number, lanes: number) {
    const output = new Uint8Array(count * SCAN_MATCH_BYTES);
    const signal = this.jobs.signal;
    const previous = this.workers.length;
    // Allocate synchronously so a failed constructor never leaves holes in
    // the pool or launches a second job before cleanup.
    try {
      while (this.workers.length < lanes - 1) this.workers.push(new ScanWorker({ name: 'nito-orchard-scan' }));
    } catch (error) {
      this.stop();
      throw error;
    }
    // Post all other slices before doing our own synchronous WASM work.
    const tasks = Array.from({ length: lanes }, async (_, i) => {
      const first = Math.floor(count * i / lanes);
      const end = Math.floor(count * (i + 1) / lanes);
      const region = batch.actions.subarray(first * SCAN_RECORD_BYTES, end * SCAN_RECORD_BYTES);
      const start = batch.start + first;
      let result: Uint8Array;
      if (i === lanes - 1) {
        result = reader.trialDecrypt(start, region);
      } else {
        const job: ScanJob = { start, actions: region.slice() };
        if (i >= previous) {
          job.init = { module, context: reader.readerContext() };
        }
        result = await runLane(this.workers[i], job, signal);
      }
      try {
        signal.throwIfAborted();
        if (result.length !== (end - first) * SCAN_MATCH_BYTES) throw new Error('Invalid scan result.');
        output.set(result, first * SCAN_MATCH_BYTES);
      } finally {
        result.fill(0);
      }
    });
    try {
      await Promise.all(tasks);
      return output;
    } catch (error) {
      this.stop();
      output.fill(0);
      throw error;
    }
  }
}
