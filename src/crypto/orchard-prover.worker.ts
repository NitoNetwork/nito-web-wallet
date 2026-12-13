import type { WalletSourceKind } from '../domain/wallet-policy';
import { loadParallelOrchard } from './orchardParallel';
import { signSessionPsbt } from './signSessionPsbt';
import {
  decodeBip39SessionSecret,
  wipeBip39SessionSecret,
} from './bip39SessionSecret';
import {
  decryptSecretVault,
  destroySecretVault,
  type SecretVault,
} from './secretVault';
import {
  instantiateNitoWasmCrypto,
  NitoCryptoError,
  type NitoWasmCrypto,
} from './wasmAbi';
import type { CryptoWorkerCommand } from './workerProtocol';

export type OrchardProverJob =
  | { module: WebAssembly.Module; threadedModule?: WebAssembly.Module; threads?: number; failure?: Int32Array }
  | {
      command: Extract<
        CryptoWorkerCommand,
        { type: 'buildOrchardSpend' | 'signPsbt' }
      >;
      vault: SecretVault;
      source: WalletSourceKind;
    };

let core: Promise<NitoWasmCrypto> | undefined;
async function run(job: OrchardProverJob, port: MessagePort) {
  if ('module' in job) {
    const parallel = loadParallelOrchard(job.threadedModule, job.threads, job.failure);
    core = parallel.then(result => {
      if (result) return result;
      if (job.threads !== undefined) throw new Error('Threaded Orchard prover unavailable.');
      return instantiateNitoWasmCrypto(job.module);
    });
    (await core).invoke('warmOrchardProver', {});
    // Firefox cannot deserialize a compiled module returned through this MessagePort.
    // The parent already owns the module and can pass it to other workers directly.
    return Boolean(await parallel);
  }
  const wasm = await core;
  if (!wasm) throw new Error('Orchard prover is not initialized.');
  let plaintext = '';
  try {
    if (job.command.type === 'signPsbt') {
      return await signSessionPsbt(wasm, job.vault, job.source, job.command);
    }
    const { witnesses, expectedRoot, recipients, feeRate, feeSats, consolidation } = job.command;
    plaintext = await decryptSecretVault(job.vault);
    const secret = job.source === 'bip39-hd'
      ? decodeBip39SessionSecret(plaintext)
      : { version: 1 as const, mnemonic: plaintext, bip39Passphrase: '' };
    try {
      return wasm.invoke('buildOrchardSpend', {
        mnemonic: secret.mnemonic,
        bip39Passphrase: secret.bip39Passphrase,
        witnesses,
        expectedRoot,
        recipients,
        feeRate,
        feeSats,
        consolidation,
      }, consolidation ? percent => port.postMessage({ percent }) : undefined);
    } finally {
      wipeBip39SessionSecret(secret);
    }
  } finally {
    plaintext = '';
    destroySecretVault(job.vault);
  }
}

globalThis.addEventListener(
  'message',
  (event: MessageEvent<OrchardProverJob>) => {
    const port = event.ports[0];
    void run(event.data, port)
      .then(
        (result) => port.postMessage({ result }),
        (error: unknown) =>
          port.postMessage({
            error: {
              code:
                error instanceof NitoCryptoError
                  ? error.code
                  : error instanceof WebAssembly.RuntimeError || error instanceof RangeError
                    ? 'CRYPTO_WORKER_TERMINATED'
                    : 'CRYPTO_WORKER_ERROR',
              message:
                error instanceof Error
                  ? error.message
                  : 'Orchard proving failed.',
            },
          }),
      )
      .finally(() => port.close());
  },
);
