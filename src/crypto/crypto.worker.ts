import { signSessionPsbt } from './signSessionPsbt';
import {
  deriveEmailCredentialMnemonic,
  normalizeEmail,
  normalizeEmailPassword,
} from '../compat/email-credentials';
import { HD_ACCOUNT_TEMPLATES, deriveHdPath } from '../domain/wallet-policy';
import { normalizeBip39Passphrase } from './bip39Passphrase';
// oxlint-disable-next-line import/default -- Vite bundles this module as a dedicated worker.
import OrchardProverWorker from './orchard-prover.worker?worker';
import type { OrchardProverJob } from './orchard-prover.worker';
import { extraProofTimeMs } from './workerProtocol';
import { OrchardScanPool } from './orchardScanPool';
import { CacheVault } from './cacheVault';
import { LocalSyncCache } from './localSyncCache';
import type { SyncAccess } from '../wallet/syncCacheTypes';
import { MAX_ORCHARD_THREADS, orchardThreadBudget, smallerPool } from './orchardThreads';
import { encodeOrchardAddress } from './orchardAddress';
import {
  decodeBip39SessionSecret,
  encodeBip39SessionSecret,
  wipeBip39SessionSecret,
} from './bip39SessionSecret';
import {
  createPasswordSecretVault,
  createRandomSecretVault,
  decryptPasswordSecretVault,
  decryptSecretVault,
  destroySecretVault,
  type SecretVault,
} from './secretVault';
import {
  NitoCryptoError,
  NitoWasmCrypto,
  instantiateNitoWasmCrypto,
} from './wasmAbi';
import type {
  CryptoWorkerCapabilities,
  CryptoWorkerCommand,
  CryptoWorkerRequest,
  CryptoWorkerProgress,
  CryptoWorkerResponse,
  DerivedAddress,
  PrivateKeyInfo,
  WalletSessionSummary,
} from './workerProtocol';

type CryptoWorkerScope = {
  readonly location: Location;
  addEventListener(
    type: 'message',
    listener: (event: MessageEvent<unknown>) => void,
  ): void;
  postMessage(message: CryptoWorkerResponse | CryptoWorkerProgress): void;
  close(): void;
};

type ActiveSession =
  | {
      id: string;
      source: 'bip39-hd';
      secretVault: SecretVault;
      wordCount: 12 | 24;
      createdAt: string;
      primaryAddresses: DerivedAddress[];
    }
  | {
      id: string;
      source: 'email-credentials';
      secretVault: SecretVault;
      wordCount: 12 | 24;
      email: string;
      createdAt: string;
      primaryAddresses: DerivedAddress[];
    }
  | {
      id: string;
      source: 'single-private-key';
      secretVault: SecretVault;
      compressed: boolean;
      createdAt: string;
      primaryAddresses: PrivateKeyInfo['addresses'];
    };

const workerScope = globalThis as unknown as CryptoWorkerScope;
const WASM_URL = new URL(
  '/wasm/nito_wallet_crypto_web.wasm',
  workerScope.location.origin,
);
const CAPABILITIES: CryptoWorkerCapabilities = {
  abiVersion: 1,
  orchard: true,
  sources: ['bip39-hd', 'single-private-key', 'email-credentials'],
  scriptTypes: ['p2pkh', 'p2sh-p2wpkh', 'p2wpkh', 'p2tr'],
  maxDerivationIndex: 9_999,
};

let compiledModule: Promise<WebAssembly.Module> | undefined;
// Only compiled public instructions are shared. Every prover owns its memory and keys.
let compiledProverModule: WebAssembly.Module | undefined;
let cryptoPromise: Promise<NitoWasmCrypto> | undefined;
let prover: Worker | undefined;
let requestedThreads = 0;
let runningThreads = 0;
let retryThreads: number | undefined;
const threadFailures = new WeakMap<Worker, Int32Array>();
let activeDefaultProofs = 0;
let proverReady: Promise<Worker | NitoWasmCrypto> | undefined;
let orchardCore: Promise<NitoWasmCrypto> | undefined;
let readerReady: Promise<NitoWasmCrypto> | undefined;
let scanPool: OrchardScanPool | undefined;
let proverLifetime = new AbortController();
let consolidationPool: { group: string; workers: Worker[]; controller: AbortController } | undefined;
let activeSession: ActiveSession | undefined;
let syncCache: { instance: string; storage?: LocalSyncCache } | undefined;

const BIP39_VAULT_CONTEXT = 'nito-wallet-web:bip39-session:v2';
const PRIVATE_KEY_VAULT_CONTEXT = 'nito-wallet-web:private-key-session:v1';
const emailVaultContext = (email: string) =>
  `nito-wallet-web:email-session:v1:${email}`;

async function loadCrypto(): Promise<NitoWasmCrypto> {
  compiledModule ??= (async () => {
    const response = await fetch(WASM_URL, {
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'error',
    });
    if (!response.ok) {
      throw new NitoCryptoError(
        'WASM_LOAD_FAILED',
        `The cryptographic core could not be loaded (${response.status}).`,
      );
    }
    const bytes = await response.arrayBuffer();
    return WebAssembly.compile(bytes);
  })();
  return cryptoPromise ??= compiledModule.then(module => instantiateNitoWasmCrypto(module));
}

class OrchardThreadFault extends NitoCryptoError {}

function proverRequest(worker: Worker, job: OrchardProverJob, onProgress?: (percent: number) => void, signal = proverLifetime.signal, startupMs = 110_000): Promise<unknown> {
  signal.throwIfAborted();
  const { port1, port2 } = new MessageChannel();
  const defaultProof = worker === prover && 'command' in job;
  if (defaultProof) activeDefaultProofs += 1;
  let fail: () => void;
  let watchdog: ReturnType<typeof setTimeout>;
  let faultCheck: ReturnType<typeof setInterval> | undefined;
  return new Promise((resolve, reject) => {
    const stop = (trapped: boolean) => {
      worker.terminate();
      if (prover === worker) {
        prover = undefined;
        if (defaultProof) {
          retryThreads = runningThreads > 1 ? Math.min(2, smallerPool(runningThreads)) : 0;
          proverReady = undefined;
        }
      }
      const Failure = trapped ? OrchardThreadFault : NitoCryptoError;
      reject(new Failure('CRYPTO_WORKER_TERMINATED', 'The Orchard prover stopped.'));
    };
    fail = () => stop(false);
    watchdog = setTimeout(fail, 'command' in job ? 110_000 + extraProofTimeMs(job.command) : startupMs);
    // A thread can trap while its WASM parent is blocked waiting for that thread.
    const failure = threadFailures.get(worker);
    if (failure) faultCheck = setInterval(() => {
      if (Atomics.load(failure, 0)) stop(true);
    }, 250);
    worker.addEventListener('error', fail, { once: true });
    signal.addEventListener('abort', fail, { once: true });
    port1.onmessageerror = fail;
    port1.onmessage = ({ data }) => {
      if ('percent' in data) onProgress?.(data.percent);
      else if (data.error?.code === 'CRYPTO_WORKER_TERMINATED' || data.error?.code === 'WASM_ALLOCATION_FAILED') stop(true);
      else if (data.error) reject(new NitoCryptoError(data.error.code, data.error.message));
      else resolve(data.result);
    };
    worker.postMessage(job, [port2]);
  }).finally(() => {
    if (defaultProof) activeDefaultProofs -= 1;
    clearTimeout(watchdog);
    clearInterval(faultCheck);
    worker.removeEventListener('error', fail);
    signal.removeEventListener('abort', fail);
    port1.close();
    port2.close();
  });
}

async function loadProverModule(signal: AbortSignal): Promise<WebAssembly.Module | undefined> {
  if (compiledProverModule) return compiledProverModule;
  if (!globalThis.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') return;
  try {
    const response = await fetch('/wasm/nito_orchard_prover.wasm', {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    });
    if (response.ok) return await WebAssembly.compileStreaming(response);
  } catch {
    signal.throwIfAborted();
  }
}

async function warmWorker(worker: Worker, module: WebAssembly.Module, threadedModule: WebAssembly.Module | undefined,
  threads: number, signal: AbortSignal) {
  if (!threadedModule || !threads) {
    await proverRequest(worker, { module }, undefined, signal, 30_000);
    return;
  }
  const failure = new Int32Array(new SharedArrayBuffer(4));
  threadFailures.set(worker, failure);
  const ready = await proverRequest(worker, { module, threadedModule, threads, failure }, undefined, signal,
    threads <= 2 ? 15_000 : 10_000);
  if (ready !== true) throw new Error('Orchard thread pool unavailable.');
}

async function startProver(budget: number): Promise<Worker | undefined> {
  const lifetime = proverLifetime.signal;
  const wasmModule = await compiledModule;
  if (!wasmModule || lifetime.aborted || typeof Worker !== 'function') return undefined;
  const threadedModule = budget ? await loadProverModule(lifetime) : undefined;
  lifetime.throwIfAborted();
  if (threadedModule) compiledProverModule = threadedModule;
  // Retry the entire warm-up, including the proving key. A failed WASM heap
  // must never be reused. No signing request or vault has been sent yet.
  for (let count = threadedModule ? budget : 0; ; count = count > 1 ? smallerPool(count) : 0) {
    const worker = new OrchardProverWorker({ name: 'nito-orchard-prover' });
    prover = worker;
    try {
      await warmWorker(worker, wasmModule, threadedModule, count, lifetime);
      lifetime.throwIfAborted();
      runningThreads = count || 1;
      worker.addEventListener('error', () => {
        worker.terminate();
        if (prover === worker) {
          prover = undefined;
          proverReady = undefined;
        }
      }, { once: true });
      return worker;
    } catch {
      if (prover === worker) {
        worker.terminate();
        prover = undefined;
      }
      lifetime.throwIfAborted();
      if (!count) return undefined;
    }
  }
}

function sessionCore() {
  const signal = proverLifetime.signal;
  // An independent WASM memory lets us erase the Orchard keys on a network switch.
  return orchardCore ??= (async () => {
    const wasmModule = await compiledModule;
    if (!wasmModule) throw new Error('Cryptographic module unavailable.');
    const wasm = await instantiateNitoWasmCrypto(wasmModule);
    signal.throwIfAborted();
    signal.addEventListener('abort', () => wasm.dispose(), { once: true });
    return wasm;
  })().catch(error => {
    if (!signal.aborted) orchardCore = undefined;
    throw error;
  });
}

function getProver(budget: number) {
  if (consolidationPool) throw new NitoCryptoError('ORCHARD_BUSY', 'Orchard consolidation is in progress.');
  const signal = proverLifetime.signal;
  if (proverReady && requestedThreads !== budget) {
    if (activeDefaultProofs || !runningThreads) throw new NitoCryptoError('ORCHARD_BUSY', 'Orchard prover is busy.');
    prover?.terminate();
    prover = undefined;
    proverReady = undefined;
  }
  if (!proverReady) {
    if (requestedThreads !== budget) retryThreads = undefined;
    requestedThreads = budget;
    runningThreads = 0;
  }
  return proverReady ??= (async () => {
    const worker = await startProver(retryThreads ?? budget).catch(() => undefined);
    signal.throwIfAborted();
    if (worker) return worker;
    const wasm = await sessionCore();
    signal.throwIfAborted();
    wasm.invoke('warmOrchardProver', {});
    runningThreads = 1;
    return wasm;
  })().catch(error => {
    if (!signal.aborted) proverReady = undefined;
    throw error;
  });
}

function getReader(session: ActiveSession) {
  if (session.source === 'single-private-key') throw new NitoCryptoError('NOT_HD_WALLET', 'Orchard scanning requires an HD wallet.');
  const signal = proverLifetime.signal;
  return readerReady ??= (async () => {
    const wasm = await sessionCore();
    signal.throwIfAborted();
    let plaintext = await decryptSecretVault(session.secretVault);
    try {
      signal.throwIfAborted();
      const secret = session.source === 'bip39-hd' ? decodeBip39SessionSecret(plaintext)
        : { version: 1 as const, mnemonic: plaintext, bip39Passphrase: '' };
      try {
        wasm.invoke('prepareOrchardReader', { mnemonic: secret.mnemonic, bip39Passphrase: secret.bip39Passphrase });
      } finally {
        wipeBip39SessionSecret(secret);
      }
    } finally {
      plaintext = '';
    }
    return wasm;
  })().catch(error => {
    if (!signal.aborted) readerReady = undefined;
    throw error;
  });
}

function closeConsolidationPool() {
  if (!consolidationPool) return;
  consolidationPool.controller.abort();
  for (const worker of consolidationPool.workers) worker.terminate();
  consolidationPool = undefined;
}

async function openConsolidationPool(group: string, budget: number): Promise<boolean> {
  if (consolidationPool) throw new NitoCryptoError('ORCHARD_BUSY', 'Orchard consolidation is in progress.');
  if (budget < MAX_ORCHARD_THREADS || (proverReady && !runningThreads) ||
      (requestedThreads === budget && (retryThreads !== undefined || (proverReady && runningThreads < budget)))) return false;
  const lifetime = proverLifetime.signal;
  const wasmModule = await compiledModule;
  const threadedModule = await loadProverModule(lifetime);
  lifetime.throwIfAborted();
  if (consolidationPool) throw new NitoCryptoError('ORCHARD_BUSY', 'Orchard consolidation is in progress.');
  if (!wasmModule || !threadedModule || activeDefaultProofs) return false;
  compiledProverModule = threadedModule;
  // Release the idle full-size prover before allocating two independent eight-thread heaps.
  prover?.terminate();
  prover = undefined;
  proverReady = undefined;
  const pool = { group, workers: [] as Worker[], controller: new AbortController() };
  consolidationPool = pool;
  const signal = AbortSignal.any([lifetime, pool.controller.signal]);
  try {
    await Promise.all(Array.from({ length: 2 }, async () => {
      const worker = new OrchardProverWorker({ name: 'nito-orchard-consolidation' });
      pool.workers.push(worker);
      await warmWorker(worker, wasmModule, threadedModule, MAX_ORCHARD_THREADS / 2, signal);
    }));
    signal.throwIfAborted();
    return true;
  } catch {
    if (consolidationPool === pool) closeConsolidationPool();
    lifetime.throwIfAborted();
    return false;
  }
}

function clearOrchard() {
  closeConsolidationPool();
  proverLifetime.abort();
  requestedThreads = 0;
  runningThreads = 0;
  retryThreads = undefined;
  prover?.terminate();
  prover = undefined;
  proverReady = undefined;
  readerReady = undefined;
  scanPool = undefined;
  orchardCore = undefined;
  proverLifetime = new AbortController();
}

function clearSession(): void {
  syncCache = undefined;
  clearOrchard();
  if (!activeSession) return;
  destroySecretVault(activeSession.secretVault);
  if ('email' in activeSession) activeSession.email = '';
  activeSession = undefined;
}

function assertSession(sessionId: string): ActiveSession {
  if (!activeSession || activeSession.id !== sessionId) {
    throw new NitoCryptoError(
      'SESSION_LOCKED',
      'The wallet session is locked or expired.',
    );
  }
  return activeSession;
}

function normalizeMnemonic(input: string): {
  mnemonic: string;
  wordCount: 12 | 24;
} {
  const mnemonic = input.trim().toLowerCase().split(/\s+/u).join(' ');
  const count = mnemonic ? mnemonic.split(' ').length : 0;
  if (count !== 12 && count !== 24) {
    throw new NitoCryptoError(
      'INVALID_MNEMONIC',
      'A BIP39 phrase must contain 12 or 24 words.',
    );
  }
  return { mnemonic, wordCount: count };
}

function primaryHdRequests() {
  return HD_ACCOUNT_TEMPLATES.map((account) => ({
    path: deriveHdPath(account, 'external', 0),
    scriptType: account.scriptType,
  }));
}

async function createBip39SecretVault(
  mnemonic: string,
  bip39Passphrase: string,
): Promise<SecretVault> {
  let payload = encodeBip39SessionSecret(mnemonic, bip39Passphrase);
  try {
    return await createRandomSecretVault(payload, BIP39_VAULT_CONTEXT);
  } finally {
    payload = '';
  }
}

async function decryptBip39SecretVault(vault: SecretVault) {
  let payload = await decryptSecretVault(vault);
  try {
    return decodeBip39SessionSecret(payload);
  } finally {
    payload = '';
  }
}

async function openHdSession(
  mnemonicInput: string,
  source: 'bip39-hd' | 'email-credentials',
  createdAt = new Date().toISOString(),
  email?: string,
  emailPassword?: string,
  bip39PassphraseInput = '',
): Promise<WalletSessionSummary> {
  const crypto = await loadCrypto();
  const normalizedMnemonic = normalizeMnemonic(mnemonicInput);
  const { wordCount } = normalizedMnemonic;
  let mnemonic = normalizedMnemonic.mnemonic;
  let bip39Passphrase =
    source === 'bip39-hd' ? normalizeBip39Passphrase(bip39PassphraseInput) : '';
  try {
    const primaryAddresses = crypto.invoke<DerivedAddress[]>(
      'deriveAddresses',
      source === 'bip39-hd'
        ? {
            mnemonic,
            bip39Passphrase,
            requests: primaryHdRequests(),
          }
        : {
            mnemonic,
            requests: primaryHdRequests(),
          },
    );
    clearSession();
    const id = cryptoRandomId();
    if (source === 'email-credentials') {
      if (!email || emailPassword === undefined) {
        throw new NitoCryptoError(
          'EMAIL_REQUIRED',
          'Wallet email is unavailable.',
        );
      }
      const normalizedEmail = normalizeEmail(email);
      const secretVault = await createPasswordSecretVault(
        mnemonic,
        normalizeEmailPassword(emailPassword),
        normalizedEmail,
        emailVaultContext(normalizedEmail),
      );
      activeSession = {
        id,
        source,
        secretVault,
        wordCount,
        email: normalizedEmail,
        createdAt,
        primaryAddresses,
      };
    } else {
      const secretVault = await createBip39SecretVault(
        mnemonic,
        bip39Passphrase,
      );
      activeSession = {
        id,
        source,
        secretVault,
        wordCount,
        createdAt,
        primaryAddresses,
      };
    }
    return { sessionId: id, source, hd: true, wordCount, primaryAddresses };
  } finally {
    mnemonic = '';
    bip39Passphrase = '';
  }
}

async function openPrivateKeySession(
  privateKey: string,
  createdAt = new Date().toISOString(),
): Promise<WalletSessionSummary> {
  const crypto = await loadCrypto();
  const info = crypto.invoke<PrivateKeyInfo>('inspectPrivateKey', {
    privateKey,
  });
  clearSession();
  const id = cryptoRandomId();
  const secretVault = await createRandomSecretVault(
    privateKey,
    PRIVATE_KEY_VAULT_CONTEXT,
  );
  activeSession = {
    id,
    source: 'single-private-key',
    secretVault,
    compressed: info.compressed,
    createdAt,
    primaryAddresses: info.addresses,
  };
  return {
    sessionId: id,
    source: 'single-private-key',
    hd: false,
    compressed: info.compressed,
    primaryAddresses: info.addresses,
  };
}

function cryptoRandomId(): string {
  if (typeof crypto.randomUUID !== 'function') {
    throw new NitoCryptoError(
      'ENTROPY_UNAVAILABLE',
      'Secure session identifiers are unavailable.',
    );
  }
  return crypto.randomUUID();
}

async function localMaterial(core: NitoWasmCrypto, session: ActiveSession) {
  let payload = await decryptSecretVault(session.secretVault);
  try {
    if (session.source === 'single-private-key') return core.cacheMaterial(payload);
    const secret = session.source === 'bip39-hd' ? decodeBip39SessionSecret(payload)
      : { version: 1 as const, mnemonic: payload, bip39Passphrase: '' };
    try { return core.cacheMaterial({ mnemonic: secret.mnemonic, bip39Passphrase: secret.bip39Passphrase }); }
    finally { wipeBip39SessionSecret(secret); }
  } finally { payload = ''; }
}

function currentCache(access: SyncAccess) {
  assertSession(access.sessionId);
  if (!syncCache?.storage || access.instance !== syncCache.instance)
    throw new NitoCryptoError('CACHE_UNAVAILABLE', 'No active sync cache.');
  return syncCache.storage;
}

async function execute(command: CryptoWorkerCommand, onProgress?: (percent: number) => void, limit?: number): Promise<unknown> {
  const crypto = await loadCrypto();
  switch (command.type) {
    case 'health':
      return CAPABILITIES;
    case 'openSyncCache': {
      const session = assertSession(command.sessionId);
      const pending: NonNullable<typeof syncCache> = { instance: command.instance };
      syncCache = pending;
      const vault = await CacheVault.create(await localMaterial(crypto, session), command.network, command.grant);
      const storage = new LocalSyncCache(vault, command.network);
      const opened = await storage.load();
      assertSession(command.sessionId);
      if (syncCache !== pending) throw new Error('Cache session replaced.');
      pending.storage = storage;
      return opened;
    }
    case 'saveTransparentCheckpoint':
      return currentCache(command).saveTransparent(command.block);
    case 'saveOrchardCheckpoint': {
      const reader = await getReader(assertSession(command.sessionId));
      return currentCache(command).saveOrchard(reader, command.point);
    }
    case 'loadOrchardCheckpoint': {
      const reader = await getReader(assertSession(command.sessionId));
      return currentCache(command).restore(reader, command.tip);
    }
    case 'resetSyncCache': {
      const storage = currentCache(command);
      await storage.reset();
      if (syncCache?.storage === storage) syncCache = undefined;
      return null;
    }
    case 'closeSyncCache': {
      assertSession(command.sessionId);
      if (syncCache?.instance === command.instance) {
        // Keep a revoked reader's cold-page guard until its next full scan.
        // No cache key or directory survives the revocation.
        syncCache.storage?.close();
        if (!syncCache.storage?.needsPages) syncCache = undefined;
      }
      return null;
    }
    case 'createMnemonic': {
      const generated = crypto.invoke<{ mnemonic: string }>(
        'generateMnemonic',
        {
          wordCount: command.wordCount,
          ...(command.diceEntropyBase64
            ? { additionalEntropyBase64: command.diceEntropyBase64 }
            : {}),
        },
      );
      const summary = await openHdSession(
        generated.mnemonic,
        'bip39-hd',
        new Date().toISOString(),
        undefined,
        undefined,
        command.bip39Passphrase ?? '',
      );
      return { ...summary, mnemonic: generated.mnemonic };
    }
    case 'importMnemonic':
      return openHdSession(
        command.mnemonic,
        'bip39-hd',
        new Date().toISOString(),
        undefined,
        undefined,
        command.bip39Passphrase ?? '',
      );
    case 'importEmailCredentials': {
      const mnemonic = await deriveEmailCredentialMnemonic(
        command.email,
        command.password,
      );
      return openHdSession(
        mnemonic,
        'email-credentials',
        new Date().toISOString(),
        command.email,
        command.password,
      );
    }
    case 'importPrivateKey': {
      return openPrivateKeySession(command.privateKey);
    }
    case 'verifyMnemonicBackup': {
      const session = assertSession(command.sessionId);
      if (session.source !== 'bip39-hd') {
        throw new NitoCryptoError(
          'MNEMONIC_BACKUP_UNAVAILABLE',
          'Backup verification is unavailable for this wallet source.',
        );
      }
      if (
        command.answers.length !== 3 ||
        new Set(command.answers.map(({ wordIndex }) => wordIndex)).size !== 3 ||
        command.answers.some(
          ({ wordIndex, word }) =>
            !Number.isSafeInteger(wordIndex) ||
            wordIndex < 0 ||
            wordIndex >= session.wordCount ||
            word.trim() === '',
        )
      ) {
        throw new NitoCryptoError(
          'INVALID_BACKUP_VERIFICATION',
          'Backup verification answers are incomplete or invalid.',
        );
      }
      const secret = await decryptBip39SecretVault(session.secretVault);
      try {
        const words = secret.mnemonic.split(' ');
        try {
          const valid = command.answers.every(
            ({ wordIndex, word }) =>
              words[wordIndex] === word.trim().toLowerCase(),
          );
          return { valid };
        } finally {
          words.fill('');
        }
      } finally {
        wipeBip39SessionSecret(secret);
      }
    }
    case 'planOrchardConsolidation': {
      assertSession(command.sessionId);
      const { notes, feeRate, recipients } = command;
      return crypto.invoke('planOrchardConsolidation', { notes, feeRate, recipients });
    }
    case 'quoteScannedOrchardNotes': {
      assertSession(command.sessionId);
      const { recipients, feeRate, notes, maxRecipientIndex } = command;
      return crypto.invoke('quoteScannedOrchardNotes', { recipients, feeRate, notes, maxRecipientIndex });
    }
    case 'openConsolidationProvers':
      assertSession(command.sessionId);
      return openConsolidationPool(command.group, orchardThreadBudget(limit));
    case 'closeConsolidationProvers':
      assertSession(command.sessionId);
      if (command.group === consolidationPool?.group) closeConsolidationPool();
      return null;
    case 'prepareNetworkSession': {
      const session = assertSession(command.sessionId);
      if (!command.orchardEnabled) clearOrchard();
      // Scanning and previews need no proving key. Spending and shielding start
      // the prover on demand, using the thread limit selected at signing time.
      else if (session.source !== 'single-private-key') await getReader(session);
      return null;
    }
    case 'scanMempoolOrchardNotes': {
      const reader = await getReader(assertSession(command.sessionId));
      return reader.invoke('scanMempoolOrchardNotes', command.actions);
    }
    case 'scanOrchardBatch': {
      const lifetime = proverLifetime.signal;
      const reader = await getReader(assertSession(command.sessionId));
      const scanModule = await compiledModule;
      lifetime.throwIfAborted();
      if (!scanModule) throw new Error('Missing reader module.');
      scanPool ??= new OrchardScanPool(lifetime);
      const budget = activeDefaultProofs || consolidationPool ? 1 : orchardThreadBudget(limit);
      return scanPool.scan(reader, scanModule, command, budget, syncCache?.storage);
    }
    case 'getOrchardWitnesses': {
      const reader = await getReader(assertSession(command.sessionId));
      return reader.invoke('getOrchardWitnesses', { expectedRoot: command.expectedRoot, positions: command.positions });
    }
    case 'deriveAddresses':
    case 'buildOrchardSpend':
    case 'deriveOrchardAddress': {
      const session = assertSession(command.sessionId);
      if (session.source === 'single-private-key') {
        throw new NitoCryptoError(
          'NOT_HD_WALLET',
          'This operation requires an HD wallet.',
        );
      }
      let spendCore = crypto;
      if (command.type === 'buildOrchardSpend') {
        if (command.prover) {
          const pool = consolidationPool;
          const target = pool?.workers[command.prover.slot];
          if (!command.consolidation || !target || !pool || pool.group !== command.prover.group) {
            throw new NitoCryptoError('ORCHARD_PREPARED_STALE', 'Consolidation prover unavailable.');
          }
          return proverRequest(target, { command, vault: session.secretVault, source: session.source }, onProgress, pool.controller.signal);
        }
        const budget = orchardThreadBudget(limit);
        const lifetime = proverLifetime.signal;
        let dedicated = await getProver(budget);
        assertSession(command.sessionId);
        if (!(dedicated instanceof NitoWasmCrypto)) {
          const job = { command, vault: session.secretVault, source: session.source };
          let complete = false;
          try {
            return await proverRequest(dedicated, job, percent => {
              if (percent === 100) complete = true;
              onProgress?.(percent);
            });
          } catch (error) {
            // Restart only an unfinished local proof after a WASM trap. Never
            // retry a signature, validation error, timeout or broadcast here.
            if (!(error instanceof OrchardThreadFault) || complete || !retryThreads || !command.consolidation) throw error;
            lifetime.throwIfAborted();
            assertSession(command.sessionId);
            onProgress?.(0);
            dedicated = await getProver(budget);
            lifetime.throwIfAborted();
            assertSession(command.sessionId);
            if (!(dedicated instanceof NitoWasmCrypto)) return proverRequest(dedicated, job, onProgress);
          }
        }
        spendCore = dedicated;
      }
      const derive = (credentials: { mnemonic: string; bip39Passphrase?: string }) => {
        if (command.type === 'deriveAddresses') {
          return crypto.invoke<DerivedAddress[]>('deriveAddresses', {
            ...credentials,
            requests: command.requests,
          });
        }
        if (command.type === 'buildOrchardSpend') {
          const { expectedRoot, witnesses, recipients, feeSats, feeRate, consolidation } = command;
          return spendCore.invoke('buildOrchardSpend', { ...credentials, expectedRoot, witnesses, recipients, feeSats, feeRate, consolidation }, onProgress);
        }
        const { rawAddressHex, path } = crypto.invoke<{ rawAddressHex: string; path: string }>(
          'deriveOrchardAddress',
          { ...credentials, index: command.index, internal: command.internal },
        );
        return { address: encodeOrchardAddress(rawAddressHex, command.network), path, index: command.index };
      };
      if (session.source === 'bip39-hd') {
        const secret = await decryptBip39SecretVault(session.secretVault);
        try {
          return derive({ mnemonic: secret.mnemonic, bip39Passphrase: secret.bip39Passphrase });
        } finally {
          wipeBip39SessionSecret(secret);
        }
      }
      let mnemonic = await decryptSecretVault(session.secretVault);
      try {
        return derive({ mnemonic });
      } finally {
        mnemonic = '';
      }
    }
    case 'signPsbt': {
      const session = assertSession(command.sessionId);
      if (command.shield) {
        const dedicated = await getProver(orchardThreadBudget(limit));
        assertSession(command.sessionId);
        if (dedicated instanceof NitoWasmCrypto) return signSessionPsbt(dedicated, session.secretVault, session.source, command);
        return proverRequest(dedicated, { command, vault: session.secretVault, source: session.source });
      }
      return signSessionPsbt(crypto, session.secretVault, session.source, command);
    }
    case 'revealMnemonic': {
      const session = assertSession(command.sessionId);
      if (session.source === 'single-private-key') {
        throw new NitoCryptoError(
          'MNEMONIC_UNAVAILABLE',
          'This wallet session has no recovery phrase available for reveal.',
        );
      }
      if (session.source === 'email-credentials') {
        if (!command.password) {
          throw new NitoCryptoError(
            'EMAIL_REAUTHENTICATION_FAILED',
            'Incorrect password.',
          );
        }
        try {
          const mnemonic = await decryptPasswordSecretVault(
            session.secretVault,
            normalizeEmailPassword(command.password),
            session.email,
          );
          return { mnemonic, wordCount: session.wordCount };
        } catch {
          throw new NitoCryptoError(
            'EMAIL_REAUTHENTICATION_FAILED',
            'Incorrect password.',
          );
        }
      }
      const secret = await decryptBip39SecretVault(session.secretVault);
      try {
        return { mnemonic: secret.mnemonic, wordCount: session.wordCount };
      } finally {
        secret.bip39Passphrase = '';
        secret.mnemonic = '';
      }
    }
  }
}

function wipeCommandSecrets(command: CryptoWorkerCommand): void {
  switch (command.type) {
    case 'importMnemonic':
      command.mnemonic = '';
      command.bip39Passphrase = undefined;
      break;
    case 'importPrivateKey':
      command.privateKey = '';
      break;
    case 'importEmailCredentials':
      command.email = '';
      command.password = '';
      break;
    case 'createMnemonic':
      command.diceEntropyBase64 = undefined;
      command.bip39Passphrase = undefined;
      break;
    case 'signPsbt':
      command.psbtBase64 = '';
      break;
    case 'revealMnemonic':
      command.password = '';
      break;
    case 'verifyMnemonicBackup':
      for (const answer of command.answers) answer.word = '';
      command.answers.length = 0;
      break;
    default:
      break;
  }
}

function wipeResultSecrets(result: unknown): void {
  if (!result || typeof result !== 'object') return;
  const candidate = result as { mnemonic?: unknown };
  if (typeof candidate.mnemonic === 'string') candidate.mnemonic = '';
}

workerScope.addEventListener('message', (event) => {
  const request = event.data as Partial<CryptoWorkerRequest>;
  if (!request || typeof request.id !== 'string' || !request.command) return;
  const command = request.command;
  const report = command.type === 'buildOrchardSpend' && command.consolidation
    ? (percent: number) => workerScope.postMessage({ id: request.id!, percent }) : undefined;
  void execute(command, report, request.proofThreads)
    .then((result) => {
      const proofThreads = command.type !== 'scanOrchardBatch' && request.proofThreads && (consolidationPool ? MAX_ORCHARD_THREADS : runningThreads);
      workerScope.postMessage({ id: request.id!, ok: true, result, ...(proofThreads && { proofThreads }) });
      wipeResultSecrets(result);
    })
    .catch((error: unknown) => {
      const code =
        error instanceof NitoCryptoError ? error.code : 'CRYPTO_WORKER_ERROR';
      const message =
        error instanceof Error
          ? error.message
          : 'Cryptographic operation failed.';
      workerScope.postMessage({
        id: request.id!,
        ok: false,
        error: { code, message },
      });
    })
    .finally(() => wipeCommandSecrets(command));
});
