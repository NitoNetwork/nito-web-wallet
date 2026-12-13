import type { WalletSourceKind } from '../domain/wallet-policy';
import { decodeBip39SessionSecret, wipeBip39SessionSecret } from './bip39SessionSecret';
import { decryptSecretVault, type SecretVault } from './secretVault';
import type { NitoWasmCrypto } from './wasmAbi';
import type { CryptoWorkerCommand } from './workerProtocol';

export async function signSessionPsbt(wasm: NitoWasmCrypto, vault: SecretVault, source: WalletSourceKind,
  { psbtBase64, signers, shield }: Extract<CryptoWorkerCommand, { type: 'signPsbt' }>) {
  const payment = { psbtBase64, signers, shield };
  let plaintext = await decryptSecretVault(vault);
  try {
    if (source === 'single-private-key') {
      return wasm.invoke('signPsbtWithPrivateKey', { privateKey: plaintext, ...payment });
    }
    if (source === 'email-credentials') {
      return wasm.invoke('signPsbt', { mnemonic: plaintext, ...payment });
    }
    const secret = decodeBip39SessionSecret(plaintext);
    try {
      return wasm.invoke('signPsbt', { mnemonic: secret.mnemonic, bip39Passphrase: secret.bip39Passphrase, ...payment });
    } finally {
      wipeBip39SessionSecret(secret);
    }
  } finally {
    plaintext = '';
  }
}
