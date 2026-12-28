import type { NitoNetwork } from '../network/nitoNetworks';
import type { CacheStatistics, OpenedCache, OrchardCheckpoint, SyncAccess, TransparentCheckpoint } from '../wallet/syncCacheTypes';
import type { OrchardChainSnapshot } from '../network/orchardCompact';
import type {
  TransparentScriptType,
  WalletSourceKind,
} from '../domain/wallet-policy';
import type { OrchardBatch, OrchardBatchResult, OrchardScanResult, OrchardWitness, OrchardCompactAction } from '../network/orchardCompact';

export type DerivedAddress = {
  path: string;
  scriptType: TransparentScriptType;
  address: string;
  publicKeyHex: string;
  scriptHex: string;
  redeemScriptHex?: string;
  tapInternalKeyHex?: string;
};

export type SingleKeyAddress = Omit<DerivedAddress, 'path'> & {
  /** Compression used to build and sign this exact script family. */
  publicKeyCompressed: boolean;
};

export type DerivedOrchardAddress = {
  address: string;
  path: string;
  index: number;
};

export type PrivateKeyInfo = {
  format: 'wif' | 'hex';
  compressed: boolean;
  addresses: SingleKeyAddress[];
};

export type HdSigner = {
  privateParent?: string;
  txid: string;
  vout: number;
  path: string;
  scriptType: TransparentScriptType;
};

export type SingleKeySigner = Omit<HdSigner, 'path'> & {
  publicKeyCompressed: boolean;
};

export type WalletSessionSummary = {
  sessionId: string;
  source: WalletSourceKind;
  hd: boolean;
  wordCount?: 12 | 24;
  compressed?: boolean;
  primaryAddresses: Array<DerivedAddress | SingleKeyAddress>;
};

export type CryptoWorkerCapabilities = {
  abiVersion: 1;
  orchard: true;
  sources: readonly ['bip39-hd', 'single-private-key', 'email-credentials'];
  scriptTypes: readonly ['p2pkh', 'p2sh-p2wpkh', 'p2wpkh', 'p2tr'];
  maxDerivationIndex: 9_999;
};

export type OrchardRecipient =
  | { orchardRawHex: string }
  | { transparentScriptHex: string };

type OrchardPaymentOutput = OrchardRecipient & { amountSats: string };

type OrchardPaymentInputs = {
  sessionId: string;
  expectedRoot: string;
  witnesses: OrchardWitness[];
  recipients: OrchardPaymentOutput[];
};

export type CryptoWorkerCommand =
  | { type: 'health' }
  | ({ type: 'openSyncCache'; grant: string; network: NitoNetwork } & SyncAccess)
  | ({ type: 'saveTransparentCheckpoint'; block: TransparentCheckpoint } & SyncAccess)
  | ({ type: 'loadOrchardCheckpoint'; tip: string } & SyncAccess)
  | ({ type: 'saveOrchardCheckpoint'; point: OrchardCheckpoint } & SyncAccess)
  | ({ type: 'resetSyncCache' } & SyncAccess)
  | ({ type: 'closeSyncCache' } & SyncAccess)
  | { type: 'openConsolidationProvers'; sessionId: string; group: string }
  | { type: 'closeConsolidationProvers'; sessionId: string; group: string }
  | { type: 'prepareNetworkSession'; sessionId: string; orchardEnabled: boolean }
  | {
      type: 'createMnemonic';
      wordCount: 12 | 24;
      diceEntropyBase64?: string;
      bip39Passphrase?: string;
    }
  | {
      type: 'importMnemonic';
      mnemonic: string;
      bip39Passphrase?: string;
    }
  | { type: 'importPrivateKey'; privateKey: string }
  | { type: 'importEmailCredentials'; email: string; password: string }
  | {
      type: 'verifyMnemonicBackup';
      sessionId: string;
      answers: Array<{ wordIndex: number; word: string }>;
    }
  | {
      type: 'deriveAddresses';
      sessionId: string;
      requests: Array<{ path: string; scriptType: TransparentScriptType }>;
    }
  | { type: 'deriveOrchardAddress'; sessionId: string; index: number; network: NitoNetwork; internal?: boolean }
  | { type: 'scanMempoolOrchardNotes'; sessionId: string; actions: OrchardCompactAction[] }
  | ({ type: 'scanOrchardBatch'; sessionId: string } & OrchardBatch)
  | { type: 'getOrchardWitnesses'; sessionId: string; expectedRoot: string; positions: number[] }
  | {
      type: 'quoteScannedOrchardNotes';
      maxRecipientIndex?: number;
      sessionId: string;
      recipients: OrchardPaymentOutput[];
      feeRate: string;
      notes: OrchardScanResult['notes'];
    }
  | ({
      type: 'buildOrchardSpend';
      consolidation?: boolean;
      prover?: { group: string; slot: number };
      feeRate?: string;
      feeSats: string;
    } & OrchardPaymentInputs)
  | {
      type: 'planOrchardConsolidation';
      sessionId: string;
      notes: OrchardScanResult['notes'];
      recipients?: OrchardPaymentOutput[];
      feeRate: string;
    }
  | {
      type: 'signPsbt';
      sessionId: string;
      psbtBase64: string;
      shield?: ShieldRequest;
      signers: HdSigner[] | SingleKeySigner[];
    }
  | { type: 'revealMnemonic'; sessionId: string; password?: string };

export type ShieldRequest = {
  expectedRoot: string;
  feeSats: string;
  recipients: { orchardRawHex: string; amountSats: string }[];
};
export type ShieldEnvelope = { effectsHex: string; authorizationHex: string };

// Proving work grows with the number of actions. Keep the existing timeout
// for the common one- and two-action payments.
export function extraProofTimeMs(command: CryptoWorkerCommand): number {
  const actions = command.type === 'buildOrchardSpend'
    ? Math.max(command.witnesses.length, command.recipients.length)
    : command.type === 'signPsbt' ? command.shield?.recipients.length ?? 0 : 0;
  return Math.max(0, Math.min(50, actions) - 2) * 15_000;
}

export type CryptoWorkerResultByCommand = {
  planOrchardConsolidation: {
    before: number;
    after: number;
    directMaxSats: string | null;
    laterFeeSats: string;
    paymentFeeSats: string;
    batches: { positions: number[]; amountSats: string; feeSats: string; virtualSize: number; weight: number }[];
  };
  health: CryptoWorkerCapabilities;
  openSyncCache: OpenedCache;
  saveTransparentCheckpoint: CacheStatistics;
  loadOrchardCheckpoint: { restored: OrchardChainSnapshot; stats: CacheStatistics };
  saveOrchardCheckpoint: OpenedCache;
  resetSyncCache: null;
  closeSyncCache: null;
  openConsolidationProvers: boolean;
  closeConsolidationProvers: null;
  prepareNetworkSession: null;
  createMnemonic: WalletSessionSummary & { mnemonic: string };
  importMnemonic: WalletSessionSummary;
  importPrivateKey: WalletSessionSummary;
  importEmailCredentials: WalletSessionSummary;
  verifyMnemonicBackup: { valid: boolean };
  deriveAddresses: DerivedAddress[];
  deriveOrchardAddress: DerivedOrchardAddress;
  scanMempoolOrchardNotes: { index: number; valueSats: string }[];
  scanOrchardBatch: OrchardBatchResult;
  getOrchardWitnesses: OrchardWitness[];
  quoteScannedOrchardNotes: {
    maxAmountSats?: string;
    feeSats: string;
    virtualSize: number;
    spentValueSats: string;
    spentPositions: number[];
  };
  buildOrchardSpend: {
    rawTransactionHex: string;
    txid: string;
    feeSats: string;
    virtualSize: number;
    spentValueSats: string;
    spentPositions: number[];
  };
  signPsbt: { psbtBase64: string; shield?: ShieldEnvelope };
  revealMnemonic: { mnemonic: string; wordCount: 12 | 24 };
};

export type CryptoWorkerRequest = {
  id: string;
  command: CryptoWorkerCommand;
  proofThreads?: number;
};

export type CryptoWorkerProgress = { id: string; percent: number };

export function isCryptoWorkerProgress(value: unknown): value is CryptoWorkerProgress {
  if (!value || typeof value !== 'object' || !('id' in value) || typeof value.id !== 'string'
      || !('percent' in value) || typeof value.percent !== 'number' || 'ok' in value) return false;
  return Number.isInteger(value.percent) && value.percent >= 0 && value.percent <= 100;
}

export type CryptoWorkerResponse =
  | { id: string; ok: true; result: unknown; proofThreads?: number }
  | { id: string; ok: false; error: { code: string; message: string } };

export function isCryptoWorkerResponse(
  value: unknown,
): value is CryptoWorkerResponse {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<CryptoWorkerResponse>;
  if (typeof candidate.id !== 'string' || typeof candidate.ok !== 'boolean')
    return false;
  if (candidate.ok) return 'result' in candidate;
  return (
    'error' in candidate &&
    typeof candidate.error === 'object' &&
    candidate.error !== null &&
    typeof candidate.error.code === 'string' &&
    typeof candidate.error.message === 'string'
  );
}
