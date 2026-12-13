import { instantiateOrchardThread } from './orchardWasi';

type Start = { id: number; argument: number };
type Init = { module: WebAssembly.Module; memory: WebAssembly.Memory; failure?: Int32Array };
let failure: Int32Array | undefined;
let entry: ((id: number, argument: number) => void) | undefined;

globalThis.addEventListener('message', (event: MessageEvent<Init | Start>) => {
  const job = event.data;
  if ('module' in job) {
    failure = job.failure;
    const wasm = instantiateOrchardThread(job.module, job.memory, () => -1);
    if (typeof wasm.wasi_thread_start !== 'function') throw new Error('Missing Orchard thread entry.');
    entry = wasm.wasi_thread_start as (id: number, argument: number) => void;
    globalThis.postMessage(true);
  } else {
    if (!entry) throw new Error('Orchard thread is not initialized.');
    try {
      entry(job.id, job.argument);
    } catch (error) {
      // The parent prover can be blocked in a synchronous WASM join.
      // Notify the supervising crypto worker independently of its event loop.
      if (!failure) throw error;
      Atomics.store(failure, 0, 1);
      globalThis.close();
    }
  }
});
