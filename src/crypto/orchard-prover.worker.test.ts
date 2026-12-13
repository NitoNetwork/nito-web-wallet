import { afterEach, expect, it, vi } from 'vitest';
import type { OrchardProverJob } from './orchard-prover.worker';
import { loadParallelOrchard } from './orchardParallel';
import { instantiateNitoWasmCrypto, type NitoWasmCrypto } from './wasmAbi';

vi.mock('./orchardParallel', () => ({ loadParallelOrchard: vi.fn() }));
vi.mock('./wasmAbi', async importOriginal => ({
  ...await importOriginal<typeof import('./wasmAbi')>(),
  instantiateNitoWasmCrypto: vi.fn(),
}));

afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

it.each([true, false])('acknowledges a warmed prover with a boolean (threaded %s)', async threaded => {
  vi.resetModules();
  let dispatch!: (event: MessageEvent<OrchardProverJob>) => void;
  vi.stubGlobal('addEventListener', (_: string, handler: typeof dispatch) => { dispatch = handler; });
  const invoke = vi.fn();
  const core = { invoke } as unknown as NitoWasmCrypto;
  vi.mocked(loadParallelOrchard).mockResolvedValue(threaded ? core : undefined);
  vi.mocked(instantiateNitoWasmCrypto).mockResolvedValue(core);
  await import('./orchard-prover.worker');
  const compiled = await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
  const { port1, port2 } = new MessageChannel();
  try {
    const acknowledgement = new Promise(resolve => { port1.onmessage = event => resolve(event.data); });
    dispatch(new MessageEvent('message', { data: { module: compiled, threadedModule: compiled }, ports: [port2] }));
    await expect(acknowledgement).resolves.toEqual({ result: threaded });
    expect(invoke).toHaveBeenCalledWith('warmOrchardProver', {});
  } finally {
    port1.close();
    port2.close();
  }
});
