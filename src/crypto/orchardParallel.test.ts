import { readFile } from 'node:fs/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { loadParallelOrchard } from './orchardParallel';

const pool = vi.hoisted(() => ({ active: 0, limit: 4, releases: 0, start: vi.fn(() => 1) }));
vi.mock('./orchard-thread.worker?worker', () => ({
  default: class {
    onmessage?: () => void;
    constructor() {
      if (pool.active >= pool.limit) throw new Error('Worker capacity reached');
      pool.active += 1;
    }
    postMessage() { queueMicrotask(() => this.onmessage?.()); }
    terminate() { pool.active -= 1; pool.releases += 1; }
  },
}));
vi.mock('./orchardWasi', async importOriginal => {
  const actual = await importOriginal<typeof import('./orchardWasi')>();
  return {
    ...actual,
    instantiateOrchardThread: (...args: Parameters<typeof actual.instantiateOrchardThread>) => ({
      ...actual.instantiateOrchardThread(...args),
      nito_prover_init_threads: pool.start,
    }),
  };
});

afterEach(() => {
  pool.active = 0;
  pool.limit = 4;
  pool.releases = 0;
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('reclaims failed pools and uses four workers when the browser reports sixteen but allows four', async () => {
  vi.stubGlobal('crossOriginIsolated', true);
  vi.stubGlobal('navigator', { hardwareConcurrency: 16 });
  const compiled = await WebAssembly.compile(await readFile('public/wasm/nito_orchard_prover.wasm'));
  expect(await loadParallelOrchard(compiled, 8)).toBeUndefined();
  expect(pool.active).toBe(0);
  expect(await loadParallelOrchard(compiled)).toBeDefined();
  expect(pool.start).toHaveBeenCalledExactlyOnceWith(4);
  expect(pool.active).toBe(4);
  expect(pool.releases).toBe(12);
});

it('retains the two-thread option when the reported CPU count is odd', async () => {
  vi.stubGlobal('crossOriginIsolated', true);
  vi.stubGlobal('navigator', { hardwareConcurrency: 3 });
  pool.limit = 2;
  const compiled = await WebAssembly.compile(await readFile('public/wasm/nito_orchard_prover.wasm'));
  expect(await loadParallelOrchard(compiled)).toBeDefined();
  expect(pool.start).toHaveBeenCalledExactlyOnceWith(2);
  expect(pool.releases).toBe(2);
});
