// oxlint-disable-next-line import/default -- Vite bundles this module as a dedicated worker.
import OrchardThread from './orchard-thread.worker?worker';
import { instantiateOrchardThread, orchardProverMemory } from './orchardWasi';
import { orchardThreadBudget, orchardThreadCapacity, smallerPool } from './orchardThreads';
import { isWasmCryptoExports, NitoWasmCrypto } from './wasmAbi';

async function startPool(compiled: WebAssembly.Module, count: number, timeoutMs: number, failure?: Int32Array) {
  const workers: Worker[] = [];
  const startup = new AbortController();
  const timer = setTimeout(() => startup.abort(), timeoutMs);
  try {
    const memory = new WebAssembly.Memory(orchardProverMemory);
    const state: { core?: NitoWasmCrypto } = {};
    let next = 0;
    const wasm = instantiateOrchardThread(compiled, memory, argument => {
      if (next >= workers.length) return -1;
      const id = ++next;
      workers[id - 1].postMessage({ id, argument });
      return id;
    }, percent => state.core?.reportProofProgress(percent));
    if (!isWasmCryptoExports(wasm) || typeof wasm._initialize !== 'function' ||
        typeof wasm.nito_prover_init_threads !== 'function') throw new Error('Invalid Orchard module.');
    wasm._initialize();
    await Promise.all(Array.from({ length: count }, () => new Promise<void>((resolve, reject) => {
      const worker = new OrchardThread({ name: 'nito-orchard-thread' });
      workers.push(worker);
      startup.signal.throwIfAborted();
      startup.signal.addEventListener('abort', () => reject(new Error('Orchard startup stopped.')), { once: true });
      worker.onerror = () => reject(new Error('Orchard thread failed.'));
      worker.onmessage = () => {
        worker.onmessage = null;
        worker.onerror = null;
        resolve();
      };
      worker.postMessage({ module: compiled, memory, failure });
    })));
    if (!wasm.nito_prover_init_threads(count)) throw new Error('Orchard thread pool failed.');
    state.core = new NitoWasmCrypto(wasm);
    return state.core;
  } catch {
    for (const worker of workers) worker.terminate();
    return undefined;
  } finally {
    clearTimeout(timer);
    startup.abort();
  }
}

export async function loadParallelOrchard(compiled?: WebAssembly.Module, requiredThreads?: number, failure?: Int32Array) {
  if (!compiled || !globalThis.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') return;
  if (requiredThreads !== undefined) {
    if (!Number.isInteger(requiredThreads) || requiredThreads < 1 || requiredThreads > orchardThreadCapacity().maximum) return;
    return startPool(compiled, requiredThreads, 15_000, failure);
  }
  // Some browsers expose more logical CPUs than workers they can actually start.
  const deadline = performance.now() + 15_000;
  for (let count = orchardThreadBudget(); count >= 2; count = smallerPool(count)) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    const pool = await startPool(compiled, count, count === 2 ? remaining : remaining / 2);
    if (pool) return pool;
  }
}
