// A 50-action proof can exceed 1 GiB. Grow from 8 MiB on demand.
export const orchardProverMemory = { initial: 128, maximum: 32_768, shared: true } as const;

// Host imports for Rust's wasm32-wasip1-threads reactor. No filesystem or network capabilities.
export function instantiateOrchardThread(
  module: WebAssembly.Module,
  memory: WebAssembly.Memory,
  spawn: (argument: number) => number,
  onProgress?: (percent: number) => void,
) {
  const random = (pointer: number, length: number) => {
    const target = new Uint8Array(memory.buffer, pointer, length);
    for (let offset = 0; offset < length; offset += 65_536) {
      const chunk = new Uint8Array(Math.min(length - offset, 65_536));
      try {
        crypto.getRandomValues(chunk);
        target.set(chunk, offset);
      } finally {
        chunk.fill(0);
      }
    }
    return 0;
  };
  return new WebAssembly.Instance(module, {
    env: { memory },
    nito_crypto: { fill_random: random, proof_progress: (percent: number) => onProgress?.(percent) },
    wasi: { 'thread-spawn': spawn },
    wasi_snapshot_preview1: {
      random_get: random,
      environ_sizes_get: (count: number, size: number) => {
        const view = new DataView(memory.buffer);
        view.setUint32(count, 0, true);
        view.setUint32(size, 0, true);
        return 0;
      },
      environ_get: () => 0,
      clock_time_get: (clock: number, _precision: bigint, out: number) => {
        if (clock !== 0 && clock !== 1) return 28; // EINVAL
        const ms = clock === 0 ? Date.now() : performance.now();
        new DataView(memory.buffer).setBigUint64(out, BigInt(Math.floor(ms * 1e6)), true);
        return 0;
      },
      fd_write: () => 8, // EBADF
      sched_yield: () => 0,
      proc_exit: () => { throw new Error('Orchard runtime terminated.'); },
    },
  }).exports;
}
