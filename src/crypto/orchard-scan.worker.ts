import { instantiateNitoWasmCrypto, type NitoWasmCrypto } from './wasmAbi';

// This nested worker accepts only public actions and a one-time read-only
// context. No wallet session, password, signing material or network access.
export type ScanJob = {
  start: number;
  actions: Uint8Array;
  init?: { module: WebAssembly.Module; context: Uint8Array };
};

let reader: NitoWasmCrypto | undefined;
async function decrypt({ init, start, actions }: ScanJob) {
  if (init) {
    try {
      if (reader) throw new Error('Already initialized.');
      reader = await instantiateNitoWasmCrypto(init.module);
      reader.initializeLane(init.context);
    } finally {
      init.context.fill(0);
    }
  }
  if (!reader) throw new Error('Missing reader.');
  return reader.trialDecrypt(start, actions);
}

globalThis.addEventListener('message', (event: MessageEvent<ScanJob>) => {
  const port = event.ports[0];
  if (!port) return;
  void decrypt(event.data).then(
    result => port.postMessage(result, [result.buffer]),
    () => port.postMessage(null),
  ).finally(() => port.close());
});
