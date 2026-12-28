'use client';

import {
  ArrowDownToLine,
  ArrowUpRight,
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  Copy,
  Database,
  Eye,
  EyeOff,
  ExternalLink,
  House,
  LoaderCircle,
  LockKeyhole,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Settings,
  ShieldCheck,
  Trash2,
  X,
} from 'lucide-react';
import {
  type SyntheticEvent,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import Image from 'next/image';

import { Badge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { InfoTip } from '@/components/info-tip';
import { LocalizedForm } from '@/components/localized-form';
import { OrchardSend } from '@/components/orchard-send';
import { OrchardConsolidationPanel } from '@/components/orchard-consolidation';
import { OrchardThreadSettings } from '@/components/orchard-thread-settings';
import { SyncCacheSettings, type CacheControls } from '@/components/sync-cache';
import { RecoveryPhraseCopy } from '@/components/recovery-phrase-copy';
import { WalletBalance } from '@/components/wallet-balance';
import { WalletUtxoList } from '@/components/wallet-utxo-list';
import type { DerivedOrchardAddress, WalletSessionSummary } from '@/src/crypto/workerProtocol';
import {
  DEFAULT_HD_RECEIVE_ACCOUNT_KEY,
  HD_ACCOUNT_TEMPLATES,
  offersRecoveryPhraseInSettings,
  type HdAccountKey,
  type HdAddressSequence,
  type HdBranch,
} from '@/src/domain/wallet-policy';
import {
  useI18n,
  useResetOnLanguageChange,
  type TranslationKey,
  type Translator,
} from '@/src/i18n';
import { translateNetworkError, translateWalletError } from '@/src/i18nError';
import { nitoTransactionExplorerUrl } from '@/src/network/explorer';
import { readOrchardState } from '@/src/network/orchardCompact';
import { encodeWalletAddressForNetwork, NitoElectrumClient } from '@/src/network/electrum';
import { orchardWalletActive, type NitoNetwork } from '@/src/network/nitoNetworks';
import {
  AUTO_LOCK_MINUTE_OPTIONS,
  BACKGROUND_LOCK_SECOND_OPTIONS,
  isAutoLockMinutes,
  isBackgroundLockSeconds,
  type AutoLockMinutes,
  type BackgroundLockSeconds,
} from '@/src/security/sessionPolicy';
import {
  WalletNetworkController,
  type WalletNetworkState,
} from '@/src/services/walletNetworkController';
import { createAddressQr, createOrchardAddressQr } from '@/src/ui/addressQr';
import { formatNitoAmount } from '@/src/ui/formatNito';
import {
  manualSyncAvailableAt,
  manualSyncSecondsRemaining,
} from '@/src/ui/manualSyncPolicy';
import { revealWalletStep } from '@/src/ui/revealWalletStep';
import { useAutoDismiss } from '@/src/ui/useAutoDismiss';
import {
  walletHomeBalancePresentation,
  walletNetworkStatusLabel,
} from '@/src/ui/walletHomeSummary';
import {
  HdAddressManager,
  type IssuedHdAddress,
} from '@/src/wallet/addressManager';
import { isTransparentUtxoSpendable } from '@/src/wallet/coinbaseMaturity';
import { changeAccountForWallet } from '@/src/wallet/changePolicy';
import { prepareMaxRecipients } from '@/src/wallet/sendRecipientPolicy';
import type { OrchardBalance, OrchardCancellationQuote, OrchardMaxQuote, OrchardWallet } from '@/src/wallet/orchardWallet';
import {
  acceptedTransactionAddresses,
  walletTransactionIsUnconfirmed,
  type AcceptedTransparentTransaction,
} from '@/src/wallet/transparentBroadcast';
import type {
  HdAddressDeriver,
  TransparentWalletSnapshot,
} from '@/src/wallet/transparentScan';
import {
  assertTransparentSendFitsAvailable,
  addRbfNetworkFeeMargin,
  buildTransparentConsolidation,
  buildTransparentMultiSend,
  buildTransparentRbfCancellation,
  calculateMaxTransparentSendAmount,
  DEFAULT_FEE_PER_VBYTE,
  estimateTransparentRbfCancellation,
  estimateTransparentMultiSend,
  MAX_SEND_RECIPIENTS,
  parseNitoAmountToSats,
  planTransparentConsolidation,
  TransparentSendError,
  type PreparedTransparentSend,
  type PreparedTransparentConsolidation,
  type TransparentRbfCancellationQuote,
  type TransparentPsbtSigner,
  type TransparentSendEstimate,
  type TransparentSendOutput,
  type TransparentConsolidationPlan,
} from '@/src/wallet/transparentSend';
import { WALLET_NETWORK_LOGOS } from './wallet-network-brand';
import { WalletSyncFrame } from './wallet-sync-frame';

const INPUT_CLASS =
  'mt-2 min-h-12 w-full rounded-2xl border border-sky-200/[0.12] bg-[#050d1a] px-4 py-3 text-sm text-slate-100 outline-none transition-all duration-200 placeholder:text-slate-600 hover:border-sky-200/20 hover:bg-[#07111f] focus:border-sky-300/55 focus:ring-4 focus:ring-sky-300/10';
const ACCOUNT_ZERO_EXTERNAL: Omit<HdAddressSequence, 'accountKey'> = {
  account: 0,
  branch: 'external',
};
const DISCONNECTED_SESSION_LOCK_DELAY_MS = 15_000;
type WalletDashboardProps = CacheControls & {
  chain: NitoNetwork;
  summary: WalletSessionSummary;
  orchard?: OrchardWallet;
  prepareNetworkSession: (sessionId: string, orchardEnabled: boolean) => Promise<null>;
  autoLockMinutes: AutoLockMinutes;
  backgroundLockSeconds: BackgroundLockSeconds;
  deriveAddresses: HdAddressDeriver;
  signPsbt: TransparentPsbtSigner;
  revealMnemonic: MnemonicReveal;
  onAutoLockMinutesChange: (minutes: AutoLockMinutes) => void;
  onBackgroundLockSecondsChange: (seconds: BackgroundLockSeconds) => void;
  onSensitiveRevealChange: (revealed: boolean) => void;
  onNetworkSwitchBusyChange: (busy: boolean) => void;
  onLock: () => void | Promise<void>;
};

export function WalletDashboard(props: WalletDashboardProps) {
  const { chain, deriveAddresses: deriveWorkerAddresses } = props;
  const summary = useMemo(() => {
    if (chain === 'mainnet') return props.summary;
    return {
      ...props.summary,
      primaryAddresses: props.summary.primaryAddresses.map((entry) => ({
        ...entry,
        address: encodeWalletAddressForNetwork(entry.address, entry.scriptHex, chain),
      })),
    };
  }, [props.summary, chain]);
  const deriveAddresses = useCallback<HdAddressDeriver>(
    async (sessionId, requests) => {
      const entries = await deriveWorkerAddresses(sessionId, requests);
      if (chain === 'mainnet') return entries;
      return entries.map((entry) => ({
        ...entry,
        address: encodeWalletAddressForNetwork(entry.address, entry.scriptHex, chain),
      }));
    },
    [deriveWorkerAddresses, chain],
  );
  return (
    <NetworkWalletDashboard
      key={chain}
      {...props}
      summary={summary}
      deriveAddresses={deriveAddresses}
    />
  );
}

export type MnemonicReveal = (
  password?: string,
) => Promise<{ mnemonic: string; wordCount: 12 | 24 }>;

type RecipientDraft = {
  id: number;
  address: string;
  amount: string;
};

type SendPreview = {
  outputs: TransparentSendOutput[];
  estimate: TransparentSendEstimate;
  feePerVbyte: bigint;
  changeAddress: string;
  scannedAt: string;
};

const emptySubscription = () => () => {};
const emptyWave = () => undefined;

type ConsolidationPreview = {
  plan: TransparentConsolidationPlan;
  feePerVbyte: bigint;
  changeAddress: string;
  scannedAt: string;
};

type BroadcastReceipt = {
  txid: string;
  watchAddresses: string[];
  replacementOf?: string;
  orchard?: boolean;
  rbf?: {
    original: PreparedTransparentSend;
    sourceSnapshot: TransparentWalletSnapshot;
    returnAddress: string;
  };
};

type WalletView = 'home' | 'receive' | 'send' | 'utxos' | 'settings';

const toBigInt = BigInt;
const ZERO_SATS = BigInt(0);

const sourceLabelKey = (summary: WalletSessionSummary): TranslationKey => {
  if (summary.source === 'bip39-hd') return 'wallet.bip39';
  if (summary.source === 'email-credentials') return 'wallet.email';
  return 'wallet.privateKey';
};

const familyFor = (key: HdAccountKey) =>
  HD_ACCOUNT_TEMPLATES.find((template) => template.key === key)!;

const defaultFamilyFor = (summary: WalletSessionSummary): HdAccountKey => {
  if (summary.hd) return DEFAULT_HD_RECEIVE_ACCOUNT_KEY;
  if (
    summary.primaryAddresses.some((address) => address.scriptType === 'p2wpkh')
  ) {
    return 'bech32';
  }
  const scriptType = summary.primaryAddresses[0]?.scriptType;
  return (
    HD_ACCOUNT_TEMPLATES.find((template) => template.scriptType === scriptType)
      ?.key ?? 'legacy'
  );
};

const networkTextTone = (state?: WalletNetworkState) => {
  if (
    state?.record?.status === 'fresh' &&
    (state.status === 'ready' || state.status === 'scanning')
  ) {
    return 'text-emerald-300';
  }
  if (state?.status === 'stale' || state?.status === 'error') {
    return 'text-amber-200';
  }
  return 'text-sky-200';
};

const networkLabel = (state: WalletNetworkState | undefined, t: Translator) => {
  if (!state || state.status === 'idle') return t('network.initializing');
  if (state.status === 'connecting') return t('network.connecting');
  if (state.status === 'scanning' && state.record?.status === 'fresh')
    return t('wallet.synced');
  if (state.status === 'scanning') return t('network.scanning');
  if (state.status === 'ready') return t('wallet.synced');
  if (state.status === 'stale') return t('network.stale');
  return t('network.unavailable');
};

function WalletSessionActions({
  placement,
  onLock,
  onRefresh,
}: {
  placement: 'card' | 'sidebar';
  onLock: () => void | Promise<void>;
  onRefresh: () => void;
}) {
  const { t } = useI18n();
  if (placement === 'sidebar') {
    return (
      <div className="aurora-sidebar-actions mt-auto hidden flex-col items-stretch gap-1.5 border-t border-sky-200/10 pt-4 lg:flex">
        <Button
          className="justify-start"
          variant="ghost"
          size="sm"
          onClick={onRefresh}
        >
          <RefreshCw data-icon="inline-start" />
          {t('wallet.refresh')}
        </Button>
        <Button
          className="justify-start"
          variant="ghost"
          size="sm"
          onClick={() => void onLock()}
        >
          <LockKeyhole data-icon="inline-start" />
          {t('wallet.exit')}
        </Button>
      </div>
    );
  }

  return (
    <div className="aurora-session-actions flex items-center gap-1.5 lg:hidden">
      <Button
        aria-label={t('wallet.refresh')}
        variant="ghost"
        size="icon"
        onClick={onRefresh}
      >
        <RefreshCw aria-hidden="true" />
      </Button>
      <Button variant="ghost" size="sm" onClick={() => void onLock()}>
        <LockKeyhole data-icon="inline-start" />
        {t('wallet.exit')}
      </Button>
    </div>
  );
}

function NetworkWalletDashboard({
  cache,
  show: showCache,
  summary,
  orchard,
  prepareNetworkSession,
  autoLockMinutes,
  backgroundLockSeconds,
  deriveAddresses,
  signPsbt,
  revealMnemonic,
  onAutoLockMinutesChange,
  onBackgroundLockSecondsChange,
  onSensitiveRevealChange,
  onNetworkSwitchBusyChange,
  onLock,
  chain,
}: WalletDashboardProps) {
  const { language, t } = useI18n();
  const translatorRef = useRef(t);
  const [activeView, setActiveView] = useState<WalletView>('home');
  const [network, setNetwork] = useState<WalletNetworkState>();
  const electrumRef = useRef<NitoElectrumClient | undefined>(undefined);
  const [orchardBalance, setOrchardBalance] = useState<OrchardBalance>();
  const [orchardSyncFailed, setOrchardSyncFailed] = useState(false);
  const [orchardSyncing, setOrchardSyncing] = useState(false);
  const [orchardSyncPercent, setOrchardSyncPercent] = useState<number>();
  const [orchardRefreshRevision, setOrchardRefreshRevision] = useState(0);
  const [headerHash, setHeaderHash] = useState<string>();
  const [feedCursor, setFeedCursor] = useState<string | null>(null);
  const mempoolRefresh = useRef({ scanning: false, dirty: false });
  const orchardLastSync = useRef<{ tip: number; hash?: string; revision: number } | undefined>(undefined);
  const [orchardAddress, setOrchardAddress] = useState<DerivedOrchardAddress>();
  const [orchardAddressBusy, setOrchardAddressBusy] = useState(false);
  const [sendSource, setSendSource] = useState<'transparent' | 'orchard'>('transparent');
  const [orchardPaymentBusy, setOrchardPaymentBusy] = useState(false);
  const orchardAddressOperation = useRef(0);
  const orchardIssuedIndices = useRef(new Set<number>());
  const [verifiedHeight, setVerifiedHeight] = useState<number>();
  const [readerSuspended, setReaderSuspended] = useState(false);
  const orchardEnabled = orchardWalletActive(chain, verifiedHeight);
  const showOrchard = orchardEnabled && Boolean(orchard);
  const wave = useSyncExternalStore(orchard?.consolidation?.subscribe ?? emptySubscription,
    orchard?.consolidation?.getSnapshot ?? emptyWave, emptyWave);
  const hasOrchardFunds = showOrchard && Boolean(orchardBalance?.availableNotes.length || wave);
  const transparentSendSelected = !hasOrchardFunds || sendSource === 'transparent';
  const showOrchardReceipt = showOrchard && !hasOrchardFunds &&
    Boolean(orchardBalance?.retryablePayment || orchardBalance?.pendingReceipt);
  const [keyStatus, setKeyStatus] = useState<'loading' | 'ready' | 'failed'>('ready');
  const [keyAttempt, setKeyAttempt] = useState(0);
  const requestOrchardSync = useCallback(
    () => setOrchardRefreshRevision((revision) => revision + 1),
    [],
  );
  const [receiveFormat, setReceiveFormat] = useState<HdAccountKey | 'orchard'>(() => defaultFamilyFor(summary));
  const [orchardReceiveConfirmed, setOrchardReceiveConfirmed] = useState(false);
  const receivingOrchard = showOrchard && receiveFormat === 'orchard';
  const receiveNeedsConfirmation = receivingOrchard && !orchardReceiveConfirmed;
  const showReceiveAddress = !receiveNeedsConfirmation;
  const selectedFamily = receiveFormat === 'orchard' ? defaultFamilyFor(summary) : receiveFormat;
  const [issuedAddress, setIssuedAddress] = useState<IssuedHdAddress>();
  const [addressBusy, setAddressBusy] = useState(false);
  const [recoveryBusy, setRecoveryBusy] = useState(false);
  const [sendBusy, setSendBusy] = useState(false);
  const [sendError, setSendError] = useState<string>();
  const [orchardMaxNotice, setOrchardMaxNotice] = useState<{
    recipientId: number;
    limit: NonNullable<OrchardMaxQuote['noteLimit']>;
    notes: OrchardBalance['availableNotes'];
    rate: bigint;
  }>();
  const [feeRate, setFeeRate] = useState(DEFAULT_FEE_PER_VBYTE.toString());
  const [automaticFee, setAutomaticFee] = useState<{
    scope: string;
    rate: bigint;
    fallback: boolean;
  }>();
  const [customFeeEnabled, setCustomFeeEnabled] = useState(false);
  const [recipients, setRecipients] = useState<RecipientDraft[]>([
    { id: 1, address: '', amount: '' },
  ]);
  const [sendPreview, setSendPreview] = useState<SendPreview>();
  const [preparedSend, setPreparedSend] = useState<PreparedTransparentSend>();
  const [consolidationPreview, setConsolidationPreview] =
    useState<ConsolidationPreview>();
  const [preparedConsolidation, setPreparedConsolidation] =
    useState<PreparedTransparentConsolidation>();
  const [broadcastedConsolidationTxids, setBroadcastedConsolidationTxids] =
    useState<string[]>([]);
  const [revealedMnemonic, setRevealedMnemonic] = useState<{
    mnemonic: string;
    wordCount: 12 | 24;
  }>();
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupError, setBackupError] = useState<string>();
  const [backupPassword, setBackupPassword] = useState('');
  const [backupPasswordVisible, setBackupPasswordVisible] = useState(false);
  const [backupRevealRequested, setBackupRevealRequested] = useState(false);
  const [localError, setLocalError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [manualSyncInProgress, setManualSyncInProgress] = useState(false);
  const [manualSyncCooldownOpen, setManualSyncCooldownOpen] = useState(false);
  const [manualSyncCooldownSeconds, setManualSyncCooldownSeconds] = useState(0);
  const [broadcastReceipt, setBroadcastReceipt] = useState<BroadcastReceipt>();
  const [rbfQuote, setRbfQuote] = useState<TransparentRbfCancellationQuote | OrchardCancellationQuote>();
  const [rbfBusy, setRbfBusy] = useState(false);
  const [rbfError, setRbfError] = useState<string>();
  const networkSwitchBusy = sendBusy || rbfBusy || orchardPaymentBusy || Boolean(wave?.running);
  useLayoutEffect(() => {
    onNetworkSwitchBusyChange(networkSwitchBusy);
  }, [networkSwitchBusy, onNetworkSwitchBusyChange]);
  const clearTranslatedStatus = useCallback(() => {
    setBackupError(undefined);
    setLocalError(undefined);
    setNotice(undefined);
    setRbfError(undefined);
    setSendError(undefined);
  }, []);
  useResetOnLanguageChange(clearTranslatedStatus);
  const closeBroadcastDialog = useCallback(() => {
    setBroadcastReceipt(undefined);
    setRbfQuote(undefined);
    setRbfError(undefined);
  }, []);
  const controllerRef = useRef<WalletNetworkController | undefined>(undefined);
  const manualSyncAvailableAtRef = useRef(0);
  const addressManagerRef = useRef<HdAddressManager | undefined>(undefined);
  const addressOperationRef = useRef(0);
  const nextRecipientIdRef = useRef(2);
  const sendDraftRevision = useRef(0);
  const recipientAddressRefs = useRef<Record<number, HTMLInputElement | null>>(
    {},
  );
  const pendingRecipientFocusRef = useRef<number | undefined>(undefined);
  const sendPreviewButtonRef = useRef<HTMLButtonElement | null>(null);
  const sendSignButtonRef = useRef<HTMLButtonElement | null>(null);
  const sendBroadcastButtonRef = useRef<HTMLButtonElement | null>(null);
  const consolidationSignButtonRef = useRef<HTMLButtonElement | null>(null);
  const consolidationBroadcastButtonRef = useRef<HTMLButtonElement | null>(
    null,
  );
  const sendErrorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    onSensitiveRevealChange(Boolean(revealedMnemonic));
  }, [onSensitiveRevealChange, revealedMnemonic]);

  useEffect(
    () => () => onSensitiveRevealChange(false),
    [onSensitiveRevealChange],
  );

  useEffect(() => {
    if (!revealedMnemonic) return;
    const timer = setTimeout(() => {
      setRevealedMnemonic(undefined);
      setBackupRevealRequested(false);
      setBackupPassword('');
      setBackupPasswordVisible(false);
    }, 60_000);
    return () => clearTimeout(timer);
  }, [revealedMnemonic]);

  useAutoDismiss(notice, setNotice);

  useEffect(() => {
    if (!manualSyncCooldownOpen) return;
    const updateCountdown = () => {
      setManualSyncCooldownSeconds(
        manualSyncSecondsRemaining(manualSyncAvailableAtRef.current),
      );
    };
    updateCountdown();
    const timer = window.setInterval(updateCountdown, 250);
    return () => window.clearInterval(timer);
  }, [manualSyncCooldownOpen]);

  useEffect(() => {
    translatorRef.current = t;
  }, [t]);

  useEffect(() => {
    if (network?.record?.staleReason !== 'connection-lost') return;
    const timer = window.setTimeout(() => {
      void onLock();
    }, DISCONNECTED_SESSION_LOCK_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [network?.record?.staleReason, onLock]);

  useEffect(() => {
    const target =
      activeView === 'send'
        ? preparedSend
          ? sendBroadcastButtonRef.current
          : sendPreview
            ? sendSignButtonRef.current
            : null
        : activeView === 'home'
          ? preparedConsolidation
            ? consolidationBroadcastButtonRef.current
            : consolidationPreview
              ? consolidationSignButtonRef.current
              : null
          : null;
    if (!target) return;

    const frame = window.requestAnimationFrame(() => {
      revealWalletStep(target);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [
    activeView,
    consolidationPreview,
    preparedConsolidation,
    preparedSend,
    sendPreview,
  ]);

  useEffect(() => {
    if ((activeView !== 'send' && activeView !== 'home') || !sendError) return;

    const frame = window.requestAnimationFrame(() => {
      revealWalletStep(sendErrorRef.current);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [activeView, sendError]);

  useEffect(() => {
    const recipientId = pendingRecipientFocusRef.current;
    if (recipientId === undefined) return;
    pendingRecipientFocusRef.current = undefined;

    const frame = window.requestAnimationFrame(() => {
      revealWalletStep(recipientAddressRefs.current[recipientId]);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [recipients.length]);

  useEffect(() => {
    let active = true;
    const electrum = new NitoElectrumClient(undefined, { network: chain });
    electrumRef.current = electrum;
    const controller = new WalletNetworkController(
      () => electrum,
      undefined,
      chain,
    );
    const addressManager = summary.hd
      ? new HdAddressManager(summary.sessionId, deriveAddresses, chain)
      : undefined;
    controllerRef.current = controller;
    addressManagerRef.current = addressManager;
    let previouslyEnabled = false;
    const updateTip = (connected: boolean) => {
      if (!active) return;
      const hash = connected ? electrum.tipHash : undefined;
      const height = hash ? electrum.blockHeight : undefined;
      const enabled = orchardWalletActive(chain, height);
      orchard?.setChainTip(height, connected ? undefined : 'connection-lost');
      if (connected) setReaderSuspended(false);
      else if (previouslyEnabled) setReaderSuspended(true);
      setVerifiedHeight(height);
      setHeaderHash(hash);
      if (previouslyEnabled && !enabled) {
        orchardAddressOperation.current++;
        orchardLastSync.current = undefined;
        setOrchardBalance(undefined);
        setOrchardAddress(undefined);
        setOrchardAddressBusy(false);
        setOrchardReceiveConfirmed(false);
        setOrchardSyncFailed(false);
        setOrchardSyncing(false);
        setOrchardSyncPercent(undefined);
        setReceiveFormat(format => format === 'orchard' ? defaultFamilyFor(summary) : format);
        setSendSource('transparent');
        setOrchardMaxNotice(undefined);
        setFeedCursor(null);
        sendDraftRevision.current++;
        setSendPreview(undefined);
        setPreparedSend(undefined);
      }
      previouslyEnabled = enabled;
    };
    const stopHeight = electrum.subscribeBlockHeight(() => updateTip(electrum.connected));
    const stopConnection = electrum.subscribeConnectionState(({ connected }) => updateTip(connected));
    const unsubscribe = controller.subscribe((state) => {
      if (active) {
        setNetwork(state);
        if (state.status === 'ready') setLocalError(undefined);
      }
    });
    void controller
      .start({
        wallet: summary,
        cache,
        ...(summary.hd
          ? {
              deriveAddresses,
              getIssuedAddresses: addressManager?.scanRequirements,
            }
          : {}),
      })
      .catch((caught: unknown) => {
        if (active)
          setLocalError(
            translateWalletError(caught, translatorRef.current, 'network'),
          );
      });
    return () => {
      active = false;
      addressOperationRef.current += 1;
      unsubscribe();
      stopHeight();
      stopConnection();
      orchard?.setChainTip(undefined);
      controller.close();
      if (electrumRef.current === electrum) electrumRef.current = undefined;
      if (controllerRef.current === controller)
        controllerRef.current = undefined;
      if (addressManagerRef.current === addressManager)
        addressManagerRef.current = undefined;
    };
  }, [cache, chain, deriveAddresses, orchard, summary]);

  const snapshot = network?.record?.snapshot;
  const spendableUtxoCount =
    snapshot?.utxos.filter(isTransparentUtxoSpendable).length ?? 0;
  const orchardNoteCount = showOrchard ? orchardBalance?.availableNotes.length ?? 0 : 0;
  const needsFee = activeView === 'send' || (activeView === 'home' && (spendableUtxoCount >= 21 || orchardNoteCount >= 11 || Boolean(wave)));
  const feeScope = needsFee && network?.record?.status === 'fresh'
    ? JSON.stringify([summary.sessionId, network.record.serverUrl, activeView])
    : undefined;
  const quotedFee = automaticFee?.scope === feeScope ? automaticFee : undefined;
  const feeReady = customFeeEnabled || quotedFee !== undefined;
  const orchardDraftKey = JSON.stringify([recipients, customFeeEnabled, customFeeEnabled ? feeRate : quotedFee?.rate.toString()]);

  // Quote once when the fee form opens and pin its rate through preview and signing.
  useEffect(() => {
    const controller = controllerRef.current;
    if (!feeScope || !controller) return;
    let active = true;
    void controller.estimateHighPriorityFeeRate().then(
      (rate) => {
        if (active) setAutomaticFee({ scope: feeScope, rate, fallback: false });
      },
      () => {
        if (active) setAutomaticFee({ scope: feeScope, rate: DEFAULT_FEE_PER_VBYTE, fallback: true });
      },
    );
    return () => {
      active = false;
      setAutomaticFee(undefined);
    };
  }, [feeScope]);

  const orchardTip = network?.status === 'ready' ||
    (network?.status === 'scanning' && network.record?.status !== 'stale')
    ? network.blockHeight
    : undefined;
  const orchardFresh = orchardBalance !== undefined &&
    orchardTip !== undefined &&
    orchardBalance.height === orchardTip && orchardBalance.tip === headerHash &&
    !orchardSyncing &&
    !orchardSyncFailed;
  // A transient outage need not destroy the unlocked wallet's local tree.
  // The balance and all spending stay gated on a freshly verified header.
  const keepOrchardSession = orchardEnabled || readerSuspended || Boolean(wave);
  const proving = wave?.running === 'preparing' || orchardPaymentBusy;
  useEffect(() => {
    if (proving) return electrumRef.current?.keepAliveWhileProving();
  }, [chain, summary, deriveAddresses, orchard, proving]);
  useEffect(() => {
    let active = true;
    void prepareNetworkSession(summary.sessionId, keepOrchardSession).then(
      () => { if (active) setKeyStatus('ready'); },
      () => { if (active) setKeyStatus('failed'); },
    );
    return () => { active = false; };
  }, [chain, keepOrchardSession, keyAttempt, prepareNetworkSession, summary.sessionId]);
  useEffect(() => {
    if (!showOrchard) return;
    return electrumRef.current?.watchOrchardMempool(cursor => {
      setFeedCursor(cursor);
      if (mempoolRefresh.current.scanning) mempoolRefresh.current.dirty = true;
      else requestOrchardSync();
    });
  }, [chain, showOrchard, summary, requestOrchardSync]);
  const pendingView = orchardBalance?.tip === headerHash && orchardTip === orchardBalance?.height &&
    feedCursor && orchardBalance?.mempool?.revision === feedCursor ? orchardBalance.mempool : undefined;
  useEffect(() => {
    const awaitingBatch = wave?.batches.some(b => b.txid && b.status !== 'confirmed' && b.status !== 'conflict' && b.status !== 'mempool');
    if ((orchardBalance?.mempool?.awaitingObservation || awaitingBatch) && !orchardSyncing && !orchardPaymentBusy) {
      const timer = window.setTimeout(requestOrchardSync, 5000);
      return () => window.clearTimeout(timer);
    }
  }, [orchardBalance, orchardPaymentBusy, orchardSyncing, requestOrchardSync, wave]);
  const pendingOrchardSats = showOrchard && orchardBalance
    ? orchardBalance.pendingOutgoingSats
    : ZERO_SATS;
  const pendingOrchardReceipts = pendingView?.incoming ?? ZERO_SATS;
  const projectedOrchard = (orchardBalance?.confirmedSats ?? ZERO_SATS)
    + pendingOrchardReceipts
    - (pendingView?.reserved ?? ZERO_SATS)
    - ((pendingView ? orchardBalance?.consolidationFees?.unobserved : orchardBalance?.consolidationFees?.totalPending) ?? ZERO_SATS)
    - (pendingView?.localPaymentObserved ? ZERO_SATS : pendingOrchardSats);
  const orchardNet = showOrchard && projectedOrchard > ZERO_SATS ? projectedOrchard : ZERO_SATS;

  useEffect(() => {
    if (orchardTip === undefined) orchardLastSync.current = undefined;
    const electrum = electrumRef.current;
    if (!electrum || !orchard || !showOrchard || orchardTip === undefined || orchardPaymentBusy) return;
    if (
      orchardLastSync.current?.tip === orchardTip &&
      orchardLastSync.current.hash === headerHash &&
      orchardLastSync.current.revision === orchardRefreshRevision
    ) return;
    const controller = new AbortController();
    mempoolRefresh.current = { scanning: true, dirty: false };
    setOrchardSyncing(true);
    setOrchardSyncPercent(undefined);
    setOrchardSyncFailed(false);
    void orchard.sync(controller.signal, electrum, percent => {
      if (!controller.signal.aborted) setOrchardSyncPercent(percent);
    })
      .then((balance) => {
        if (controller.signal.aborted) return;
        setOrchardBalance(balance);
        if (!balance.availableNotes.length && !orchard.consolidation.getSnapshot()) setSendSource('transparent');
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setOrchardBalance(undefined);
          if (!orchard.consolidation.getSnapshot()) setSendSource('transparent');
          setOrchardSyncFailed(true);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          orchardLastSync.current = { tip: orchardTip, hash: headerHash, revision: orchardRefreshRevision };
          setOrchardSyncing(false);
          setOrchardSyncPercent(undefined);
          mempoolRefresh.current.scanning = false;
          if (mempoolRefresh.current.dirty) requestOrchardSync();
        }
      });
    return () => {
      controller.abort();
      mempoolRefresh.current.scanning = false;
      setOrchardSyncPercent(undefined);
    };
  }, [orchard, orchardPaymentBusy, orchardRefreshRevision, orchardTip, headerHash, showOrchard, requestOrchardSync]);

  useEffect(() => {
    if (!showOrchard || orchardTip === undefined || orchardPaymentBusy || orchardSyncing) return;
    if (orchardBalance?.height === orchardTip && orchardBalance.tip === headerHash &&
        (!feedCursor || pendingView)) return;
    // The compact index can trail the Electrum tip briefly while a block is indexed.
    const retry = window.setTimeout(requestOrchardSync, 5_000);
    return () => window.clearTimeout(retry);
  }, [orchardBalance, orchardPaymentBusy, orchardSyncing, orchardTip, requestOrchardSync, showOrchard, headerHash, feedCursor, pendingView]);

  useEffect(() => () => {
    orchardAddressOperation.current += 1;
  }, []);
  const homeBalance = snapshot
    ? walletHomeBalancePresentation(snapshot)
    : undefined;
  const minedReplacement = orchardBalance?.confirmedReplacement;
  if (broadcastReceipt?.orchard && minedReplacement?.replacementOf === broadcastReceipt.txid) {
    setBroadcastReceipt({ ...minedReplacement, orchard: true, watchAddresses: [] });
    setRbfQuote(undefined);
    setRbfError(undefined);
  }
  const broadcastIsUnconfirmed = Boolean(
    broadcastReceipt &&
    snapshot &&
    walletTransactionIsUnconfirmed(snapshot, broadcastReceipt.txid),
  );
  const broadcastIsConfirmed = Boolean(
    broadcastReceipt &&
    (broadcastReceipt.orchard ? orchardBalance?.confirmedTxids.has(broadcastReceipt.txid) :
      snapshot?.history.some(entry => entry.txid === broadcastReceipt.txid && entry.height > 0)),
  );
  const canAttemptRbf = Boolean(
    (broadcastReceipt?.orchard ? orchardFresh && !broadcastReceipt.replacementOf &&
      orchardBalance?.pendingReceipt?.txid === broadcastReceipt.txid : broadcastReceipt?.rbf && broadcastIsUnconfirmed) &&
    network?.status === 'ready' &&
    network.record?.status === 'fresh',
  );
  const broadcastOriginalIsConfirmed = Boolean(
    broadcastReceipt?.replacementOf &&
    (broadcastReceipt.orchard ? orchardBalance?.confirmedTxids.has(broadcastReceipt.replacementOf) :
      snapshot?.history.some(entry => entry.txid === broadcastReceipt.replacementOf && entry.height > 0)),
  );

  useEffect(() => {
    if (
      !broadcastReceipt || broadcastReceipt.orchard ||
      broadcastIsConfirmed ||
      broadcastOriginalIsConfirmed
    )
      return;
    let refreshInFlight = false;
    const refreshTransactionState = () => {
      const controller = controllerRef.current;
      const current = controller?.getState();
      if (
        refreshInFlight ||
        !controller ||
        current?.status !== 'ready' ||
        current.record?.status !== 'fresh'
      ) {
        return;
      }
      refreshInFlight = true;
      void controller
        .refreshKnownAddresses(broadcastReceipt.watchAddresses)
        .catch(() => {
          // A concurrent disconnect or lock is already reflected by the
          // controller state; tracking must not create a competing error.
        })
        .finally(() => {
          refreshInFlight = false;
        });
    };
    const timer = window.setInterval(refreshTransactionState, 4_000);
    return () => window.clearInterval(timer);
  }, [broadcastIsConfirmed, broadcastOriginalIsConfirmed, broadcastReceipt]);

  const selectedSequence = useMemo<HdAddressSequence>(
    () => ({ ...ACCOUNT_ZERO_EXTERNAL, accountKey: selectedFamily }),
    [selectedFamily],
  );

  useEffect(() => {
    if (!showReceiveAddress || receivingOrchard || !summary.hd || network?.status !== 'ready' || !snapshot) return;
    if (issuedAddress && issuedAddress.accountKey === selectedFamily) {
      return;
    }
    const manager = addressManagerRef.current;
    if (!manager) return;
    const operation = addressOperationRef.current + 1;
    addressOperationRef.current = operation;
    setAddressBusy(true);
    setLocalError(undefined);
    void manager
      .currentOrPrimary(selectedSequence, snapshot.addresses)
      .then((issued) => {
        if (addressOperationRef.current === operation) setIssuedAddress(issued);
      })
      .catch((caught: unknown) => {
        if (addressOperationRef.current === operation)
          setLocalError(translateWalletError(caught, translatorRef.current));
      })
      .finally(() => {
        if (addressOperationRef.current === operation) setAddressBusy(false);
      });
  }, [
    issuedAddress,
    network?.status,
    receivingOrchard,
    selectedFamily,
    selectedSequence,
    snapshot,
    showReceiveAddress,
    summary.hd,
  ]);

  const singleKeyAddress = useMemo(
    () =>
      summary.primaryAddresses.find(
        (address) => address.scriptType === 'p2wpkh',
      ),
    [summary.primaryAddresses],
  );

  const receiveBusy = receivingOrchard ? orchardAddressBusy : addressBusy;
  const selectedHdAddress = receivingOrchard
    ? orchardAddress
    : (issuedAddress?.accountKey === selectedFamily ? issuedAddress : undefined);
  const displayedHdAddress =
    summary.hd && showReceiveAddress && !receiveBusy ? selectedHdAddress : undefined;
  const receiveAddress = summary.hd ? displayedHdAddress?.address : singleKeyAddress?.address;
  const receiveIndexSuffix = displayedHdAddress
    ? t('receive.indexSuffix', { index: displayedHdAddress.index })
    : '';
  const receiveLabel = receivingOrchard ? t('orchard.family') : familyFor(selectedFamily).label;
  const receiveQr = useMemo(
    () => receiveAddress
      ? receivingOrchard
        ? createOrchardAddressQr(receiveAddress)
        : createAddressQr(receiveAddress, chain)
      : undefined,
    [chain, receiveAddress, receivingOrchard],
  );

  const issueOrchardAddress = async () => {
    if (
      !showReceiveAddress || !receivingOrchard || !orchard ||
      !orchardFresh || !orchardBalance || orchardAddressBusy
    ) return;
    const operation = ++orchardAddressOperation.current;
    let index = 0;
    if (orchardAddress) {
      const used = new Set(orchardBalance.usedIndices);
      while (used.has(index) || orchardIssuedIndices.current.has(index)) index += 1;
    }
    setOrchardAddressBusy(true);
    setLocalError(undefined);
    setNotice(undefined);
    try {
      const address = await orchard.deriveAddress(index);
      if (operation !== orchardAddressOperation.current) return;
      orchardIssuedIndices.current.add(index);
      setOrchardAddress(address);
    } catch (caught: unknown) {
      if (operation === orchardAddressOperation.current)
        setLocalError(translateWalletError(caught, t));
    } finally {
      if (operation === orchardAddressOperation.current) setOrchardAddressBusy(false);
    }
  };

  const issueInitialOrchardAddress = useEffectEvent(() => {
    void issueOrchardAddress();
  });
  useEffect(() => {
    if (activeView === 'receive' && showReceiveAddress && receivingOrchard && orchardFresh && !orchardAddress) {
      const frame = requestAnimationFrame(() => issueInitialOrchardAddress());
      return () => cancelAnimationFrame(frame);
    }
  }, [activeView, orchardAddress, orchardFresh, receivingOrchard, showReceiveAddress]);

  if (
    network?.status === 'error' ||
    network?.status === 'stale' ||
    network?.record?.status !== 'fresh' ||
    !snapshot
  ) {
    return (
      <>
        <WalletScanGate
          chain={chain}
          error={localError ?? translateNetworkError(network?.errorCode, t)}
          network={network}
          onExit={onLock}
          onRetry={() => void refreshWallet()}
          singleKey={!summary.hd}
        />
        {broadcastReceipt && (!broadcastReceipt.orchard || showOrchard) ? (
          <TransactionBroadcastDialog
            chain={chain}
            busy={rbfBusy}
            canAttemptRbf={false}
            error={rbfError}
            isConfirmed={broadcastIsConfirmed}
            originalIsConfirmed={broadcastOriginalIsConfirmed}
            onCancelRbf={() => {
              setRbfQuote(undefined);
              setRbfError(undefined);
            }}
            onClose={closeBroadcastDialog}
            onConfirmRbf={() => void broadcastRbfCancellation()}
            onPrepareRbf={() => void prepareRbfCancellation()}
            quote={rbfQuote}
            receipt={broadcastReceipt}
          />
        ) : null}
      </>
    );
  }

  if (manualSyncInProgress) {
    return (
      <WalletScanGate
        chain={chain}
        network={network}
        onExit={onLock}
        onRetry={() => undefined}
        singleKey={!summary.hd}
      />
    );
  }

  function selectReceiveFormat(format: HdAccountKey | 'orchard') {
    if (receiveFormat === format) return;
    addressOperationRef.current += 1;
    setReceiveFormat(format);
    setIssuedAddress(undefined);
    setAddressBusy(false);
    setLocalError(undefined);
    setNotice(undefined);
  }

  async function reserveNewAddress() {
    const manager = addressManagerRef.current;
    if (!manager || !snapshot || !summary.hd) return;
    const operation = addressOperationRef.current + 1;
    addressOperationRef.current = operation;
    setAddressBusy(true);
    setLocalError(undefined);
    setNotice(undefined);
    try {
      let knownAddresses = snapshot.addresses;
      while (addressOperationRef.current === operation) {
        const issued = await manager.reserveNew(
          selectedSequence,
          knownAddresses,
        );
        if (addressOperationRef.current !== operation) return;
        const alreadyCovered = knownAddresses.some(
          (address) =>
            address.ownerKind === 'hd' &&
            address.account === issued.account &&
            address.accountKey === issued.accountKey &&
            address.branch === issued.branch &&
            address.index === issued.index &&
            address.path === issued.path &&
            address.address === issued.address,
        );
        if (alreadyCovered) {
          setIssuedAddress(issued);
          setNotice(
            t('notice.addressReady', {
              family: familyFor(selectedFamily).label,
              index: issued.index,
            }),
          );
          return;
        }
        const refreshed = await controllerRef.current?.refresh();
        if (addressOperationRef.current !== operation) return;
        if (refreshed?.status !== 'ready' || !refreshed.record) {
          setLocalError(t('receive.syncRequired'));
          return;
        }
        knownAddresses = refreshed.record.snapshot.addresses;
        const checked = knownAddresses.find(
          (address) => address.address === issued.address,
        );
        if (!checked) {
          setLocalError(t('receive.syncRequired'));
          return;
        }
        if (checked.used) continue;
        setIssuedAddress(issued);
        setNotice(
          t('notice.addressReservedScanned', {
            family: familyFor(selectedFamily).label,
            index: issued.index,
          }),
        );
        return;
      }
    } catch (caught: unknown) {
      if (addressOperationRef.current === operation)
        setLocalError(translateWalletError(caught, t));
    } finally {
      if (addressOperationRef.current === operation) setAddressBusy(false);
    }
  }

  async function refreshWallet(): Promise<boolean> {
    setLocalError(undefined);
    setNotice(undefined);
    try {
      const state = await controllerRef.current?.refresh();
      return state?.status === 'ready';
    } catch (caught: unknown) {
      setLocalError(translateWalletError(caught, t, 'network'));
      return false;
    }
  }

  async function runManualWalletSync() {
    const now = Date.now();
    const secondsRemaining = manualSyncSecondsRemaining(
      manualSyncAvailableAtRef.current,
      now,
    );
    if (secondsRemaining > 0) {
      setManualSyncCooldownSeconds(secondsRemaining);
      setManualSyncCooldownOpen(true);
      return;
    }

    manualSyncAvailableAtRef.current = manualSyncAvailableAt(now);
    setManualSyncCooldownOpen(false);
    setManualSyncInProgress(true);
    if (showOrchard) {
      setOrchardBalance(undefined);
      setOrchardSyncFailed(false);
      requestOrchardSync();
    }
    try {
      if (await refreshWallet()) {
        setNotice(t('wallet.refreshComplete'));
      }
    } finally {
      setManualSyncInProgress(false);
    }
  }

  const invalidateSend = () => {
    sendDraftRevision.current++;
    setOrchardMaxNotice(undefined);
    setSendPreview(undefined);
    setPreparedSend(undefined);
    setConsolidationPreview(undefined);
    setPreparedConsolidation(undefined);
    setBroadcastedConsolidationTxids([]);
    setSendError(undefined);
  };

  const cancelPreparedSend = () => {
    setPreparedSend(undefined);
    setSendPreview(undefined);
    setSendError(undefined);
    window.requestAnimationFrame(() => {
      revealWalletStep(sendPreviewButtonRef.current);
    });
  };

  const updateRecipient = (
    id: number,
    field: 'address' | 'amount',
    value: string,
  ) => {
    setRecipients((current) =>
      current.map((recipient) =>
        recipient.id === id ? { ...recipient, [field]: value } : recipient,
      ),
    );
    invalidateSend();
  };

  const clearRecipients = () => {
    setOrchardMaxNotice(undefined);
    setRecipients([{ id: nextRecipientIdRef.current++, address: '', amount: '' }]);
  };

  const parseFeeRate = () => {
    if (!customFeeEnabled) {
      if (!quotedFee) throw new TransparentSendError('invalid-fee-rate');
      return quotedFee.rate;
    }
    if (!/^\d+$/u.test(feeRate)) {
      throw new TransparentSendError('invalid-fee-rate');
    }
    const parsed = BigInt(feeRate);
    if (parsed < BigInt(1) || parsed > BigInt(10_000)) {
      throw new TransparentSendError('invalid-fee-rate');
    }
    return parsed;
  };

  const recipientOutputs = (): TransparentSendOutput[] =>
    recipients.map(({ address, amount }) => ({ address, amountSats: parseNitoAmountToSats(amount) }));

  async function ensureSendChange(outputs: readonly TransparentSendOutput[]) {
    const accountKey = changeAccountForWallet(
      outputs.map((output) => output.address),
      summary,
      chain,
    );
    const changeTemplate = HD_ACCOUNT_TEMPLATES.find(
      (template) => template.key === accountKey,
    )!;
    const controller = controllerRef.current;
    if (!controller) {
      throw Object.assign(new Error('NETWORK_SYNC_FAILED'), {
        code: 'NETWORK_SYNC_FAILED',
      });
    }
    // A live Electrum notification may already be reconciling one address.
    // Await that bounded work, but never start a new HD discovery scan here.
    await controller.waitForIdle();
    const current = controller.getState();
    if (current.status !== 'ready' || current.record?.status !== 'fresh') {
      throw Object.assign(new Error('FRESH_SYNC_REQUIRED'), {
        code: 'FRESH_SYNC_REQUIRED',
      });
    }
    if (!summary.hd) {
      const change = summary.primaryAddresses.find(
        (address) => address.scriptType === changeTemplate.scriptType,
      );
      if (!change) throw new TransparentSendError('change-address-unavailable');
      return {
        changeAddress: change.address,
        snapshot: current.record.snapshot,
      };
    }

    const manager = addressManagerRef.current;
    if (!manager) throw new TransparentSendError('change-address-unavailable');
    const change = await manager.currentOrReserve(
      { account: 0, accountKey, branch: 'internal' },
      current.record.snapshot.addresses,
    );
    const coveredChange = current.record.snapshot.addresses.some(
      (address) =>
        address.ownerKind === 'hd' &&
        address.path === change.path &&
        address.address === change.address,
    );
    if (coveredChange) {
      return {
        changeAddress: change.address,
        snapshot: current.record.snapshot,
      };
    }

    // The normal change address is already part of the scanned trailing gap.
    // A refresh is only required for an explicitly issued index beyond the
    // current coverage; avoiding it keeps preview/MAX entirely local.
    const refreshed = await controller.refresh();
    if (
      refreshed.status !== 'ready' ||
      refreshed.record?.status !== 'fresh' ||
      !refreshed.record.snapshot.addresses.some(
        (address) =>
          address.ownerKind === 'hd' &&
          address.path === change.path &&
          address.address === change.address,
      )
    ) {
      throw new TransparentSendError('change-address-unavailable');
    }
    return {
      changeAddress: change.address,
      snapshot: refreshed.record.snapshot,
    };
  }

  async function ensureTaprootReturnAddress() {
    const controller = controllerRef.current;
    if (!controller) {
      throw Object.assign(new Error('NETWORK_SYNC_FAILED'), {
        code: 'NETWORK_SYNC_FAILED',
      });
    }
    await controller.waitForIdle();
    const current = controller.getState();
    if (current.status !== 'ready' || current.record?.status !== 'fresh') {
      throw Object.assign(new Error('FRESH_SYNC_REQUIRED'), {
        code: 'FRESH_SYNC_REQUIRED',
      });
    }
    if (!summary.hd) {
      const returnAddress = summary.primaryAddresses.find(
        (address) => address.scriptType === 'p2wpkh',
      );
      if (!returnAddress) {
        throw new TransparentSendError('change-address-unavailable');
      }
      return {
        returnAddress: returnAddress.address,
        snapshot: current.record.snapshot,
      };
    }

    const manager = addressManagerRef.current;
    if (!manager) throw new TransparentSendError('change-address-unavailable');
    const returnAddress = await manager.reserveNew(
      { account: 0, accountKey: 'taproot', branch: 'internal' },
      current.record.snapshot.addresses,
    );
    const isCovered = current.record.snapshot.addresses.some(
      (address) =>
        address.ownerKind === 'hd' &&
        address.path === returnAddress.path &&
        address.address === returnAddress.address,
    );
    if (isCovered) {
      return {
        returnAddress: returnAddress.address,
        snapshot: current.record.snapshot,
      };
    }

    const refreshed = await controller.refresh();
    if (
      refreshed.status !== 'ready' ||
      refreshed.record?.status !== 'fresh' ||
      !refreshed.record.snapshot.addresses.some(
        (address) =>
          address.ownerKind === 'hd' &&
          address.path === returnAddress.path &&
          address.address === returnAddress.address,
      )
    ) {
      throw new TransparentSendError('change-address-unavailable');
    }
    return {
      returnAddress: returnAddress.address,
      snapshot: refreshed.record.snapshot,
    };
  }

  async function previewSend() {
    if (!transparentSendSelected) return;
    setSendBusy(true);
    setSendError(undefined);
    setSendPreview(undefined);
    setPreparedSend(undefined);
    setConsolidationPreview(undefined);
    setPreparedConsolidation(undefined);
    setBroadcastedConsolidationTxids([]);
    try {
      const outputs = recipientOutputs();
      const feePerVbyte = parseFeeRate();
      const context = await ensureSendChange(outputs);
      const revision = sendDraftRevision.current;
      const estimate = await estimateTransparentMultiSend({
        snapshot: context.snapshot,
        orchardHeight: electrumRef.current?.tipHash ? electrumRef.current.blockHeight : undefined,
        outputs,
        feePerVbyte,
        changeAddress: context.changeAddress,
      });
      if (revision !== sendDraftRevision.current) return;
      assertTransparentSendFitsAvailable(estimate.fitsAvailable);
      setSendPreview({
        outputs,
        estimate,
        feePerVbyte,
        changeAddress: context.changeAddress,
        scannedAt: context.snapshot.scannedAt,
      });
    } catch (caught: unknown) {
      setSendPreview(undefined);
      setSendError(translateWalletError(caught, t));
    } finally {
      setSendBusy(false);
    }
  }

  async function applyMax(selected: number) {
    if (!snapshot || sendBusy) return;
    invalidateSend();
    const revision = sendDraftRevision.current;
    setSendBusy(true);
    try {
      const feePerVbyte = parseFeeRate();
      const { outputs, targetIndex } = prepareMaxRecipients(
        recipients, selected, transparentSendSelected ? parseNitoAmountToSats
          : amount => parseNitoAmountToSats(amount, { minimumSats: BigInt(1) }),
      );
      let amountSats: bigint;
      let noteLimit: OrchardMaxQuote['noteLimit'];
      if (transparentSendSelected) {
        const context = await ensureSendChange(outputs);
        ({ amountSats } = await calculateMaxTransparentSendAmount({ ...context, orchardHeight: electrumRef.current?.tipHash ? electrumRef.current.blockHeight : undefined, outputs, targetIndex, feePerVbyte }));
      } else {
        if (!orchard || !orchardFresh) return;
        ({ amountSats, noteLimit } = await orchard.quoteMaxAmount(outputs, targetIndex, { rate: feePerVbyte, automatic: !customFeeEnabled }));
      }
      if (sendDraftRevision.current !== revision) return;
      const recipientId = recipients[selected]!.id;
      updateRecipient(recipientId, 'amount', formatNitoAmount(amountSats, { language, useGrouping: false }));
      if (noteLimit && orchardBalance) {
        setOrchardMaxNotice({ recipientId, limit: noteLimit, notes: orchardBalance.availableNotes, rate: feePerVbyte });
      }
    } catch (caught: unknown) {
      if (sendDraftRevision.current === revision) setSendError(translateWalletError(caught, t));
    } finally {
      setSendBusy(false);
    }
  }

  async function reviewMaxConsolidation() {
    if (!orchard || !orchardFresh || sendBusy || wave || !orchardMaxNotice) return;
    const revision = sendDraftRevision.current;
    setSendBusy(true);
    setSendError(undefined);
    try {
      const review = await orchard.quoteConsolidation({ rate: parseFeeRate(), automatic: !customFeeEnabled });
      if (sendDraftRevision.current === revision) orchard.consolidation.show(review, orchardDraftKey);
    } catch (caught) {
      if (sendDraftRevision.current === revision) setSendError(translateWalletError(caught, t));
    } finally {
      setSendBusy(false);
    }
  }

  async function signSend() {
    if (!sendPreview || !transparentSendSelected) return;
    setSendBusy(true);
    setSendError(undefined);
    try {
      const controller = controllerRef.current;
      await controller?.waitForIdle();
      const current = controller?.getState();
      if (
        current?.status !== 'ready' ||
        current.record?.status !== 'fresh' ||
        current.record.snapshot.scannedAt !== sendPreview.scannedAt
      ) {
        throw Object.assign(new Error('SNAPSHOT_CHANGED'), {
          code: 'SNAPSHOT_CHANGED',
        });
      }
      const revision = sendDraftRevision.current;
      const prepared = await buildTransparentMultiSend({
        sessionId: summary.sessionId,
        snapshot: current.record.snapshot,
        orchardHeight: electrumRef.current?.tipHash ? electrumRef.current.blockHeight : undefined,
        outputs: sendPreview.outputs,
        signPsbt,
        getShieldAnchor: async () => {
          const client = electrumRef.current;
          if (!client?.tipHash || !orchardWalletActive(chain, client.blockHeight)) throw new TransparentSendError('recipient-address-invalid');
          return (await readOrchardState(client, AbortSignal.timeout(30_000), chain)).expectedRoot;
        },
        feePerVbyte: sendPreview.feePerVbyte,
        changeAddress: sendPreview.changeAddress,
      });
      if (
        prepared.feeSats !== sendPreview.estimate.feeSats ||
        prepared.inputCount !== sendPreview.estimate.inputCount ||
        prepared.outputCount !== sendPreview.estimate.outputCount ||
        prepared.changeUsed !== sendPreview.estimate.changeUsed
      ) {
        throw new TransparentSendError('signed-transaction-mismatch');
      }
      if (revision !== sendDraftRevision.current) throw new TransparentSendError('signed-transaction-mismatch');
      setPreparedSend(prepared);
    } catch (caught: unknown) {
      setPreparedSend(undefined);
      setSendError(translateWalletError(caught, t));
    } finally {
      setSendBusy(false);
    }
  }

  async function broadcastSend() {
    if (!preparedSend || !transparentSendSelected) return;
    setSendBusy(true);
    setSendError(undefined);
    try {
      const controller = controllerRef.current;
      await controller?.waitForIdle();
      if (!controller || !sendPreview?.changeAddress) {
        throw Object.assign(new Error('SNAPSHOT_CHANGED'), {
          code: 'SNAPSHOT_CHANGED',
        });
      }
      const rbfContext = await ensureTaprootReturnAddress();
      const original = preparedSend;
      const txid = await controller.broadcastTransaction(
        preparedSend.hex,
        preparedSend.txid,
        {
          inputs: preparedSend.walletInputs,
          outputs: preparedSend.walletOutputs,
        },
      );
      if (!txid) {
        throw Object.assign(new Error('BROADCAST_NO_TXID'), {
          code: 'BROADCAST_NO_TXID',
        });
      }
      setActiveView('home');
      setSendSource('transparent');
      setNotice(undefined);
      setRbfQuote(undefined);
      setRbfError(undefined);
      setBroadcastReceipt({
        txid,
        watchAddresses: acceptedTransactionAddresses(
          acceptedTransaction(txid, preparedSend),
        ),
        rbf: {
          original,
          sourceSnapshot: rbfContext.snapshot,
          returnAddress: rbfContext.returnAddress,
        },
      });
      clearRecipients();
      setSendPreview(undefined);
      setPreparedSend(undefined);
    } catch (caught: unknown) {
      setSendError(translateWalletError(caught, t));
    } finally {
      setSendBusy(false);
    }
  }

  const acceptedTransaction = (
    txid: string,
    transaction: PreparedTransparentSend,
  ): AcceptedTransparentTransaction => ({
    txid,
    inputs: transaction.walletInputs,
    outputs: transaction.walletOutputs,
  });

  async function prepareRbfCancellation() {
    const receipt = broadcastReceipt;
    if (receipt?.orchard && orchard) {
      setRbfError(undefined);
      try { setRbfQuote(orchard.quoteCancellation(receipt.txid)); }
      catch (error) { setRbfError(translateWalletError(error, t)); }
      return;
    }
    if (!receipt?.rbf) return;
    setRbfBusy(true);
    setRbfError(undefined);
    try {
      const controller = controllerRef.current;
      await controller?.waitForIdle();
      const current = controller?.getState();
      if (
        !controller ||
        !current?.record?.snapshot ||
        current.status !== 'ready' ||
        current.record.status !== 'fresh'
      ) {
        throw Object.assign(new Error('FRESH_SYNC_REQUIRED'), {
          code: 'FRESH_SYNC_REQUIRED',
        });
      }
      if (
        !walletTransactionIsUnconfirmed(current.record.snapshot, receipt.txid)
      ) {
        throw new TransparentSendError('rbf-transaction-confirmed');
      }
      let networkFeeRate = DEFAULT_FEE_PER_VBYTE;
      try {
        networkFeeRate = addRbfNetworkFeeMargin(
          await controller.estimateHighPriorityFeeRate(),
        );
      } catch {
        // The original-rate and absolute-increase rules still protect the
        // replacement if a server temporarily cannot estimate the mempool.
      }
      setRbfQuote(
        estimateTransparentRbfCancellation({
          snapshot: receipt.rbf.sourceSnapshot,
          original: receipt.rbf.original,
          returnAddress: receipt.rbf.returnAddress,
          feePerVbyte: networkFeeRate,
        }),
      );
    } catch (caught: unknown) {
      setRbfQuote(undefined);
      setRbfError(translateWalletError(caught, t));
    } finally {
      setRbfBusy(false);
    }
  }

  async function broadcastRbfCancellation() {
    const receipt = broadcastReceipt;
    if (!rbfQuote || !receipt) return;
    if (!('feePerVbyte' in rbfQuote)) {
      if (!receipt.orchard || !orchard || !orchardFresh || receipt.txid !== rbfQuote.replacesTxid) return;
      setRbfBusy(true);
      setRbfError(undefined);
      try {
        const txid = await orchard.cancelPayment(rbfQuote, new AbortController().signal);
        setBroadcastReceipt({ txid, replacementOf: receipt.txid, orchard: true, watchAddresses: [] });
        setRbfQuote(undefined);
      } catch (error) { setRbfError(translateWalletError(error, t)); }
      finally { setRbfBusy(false); requestOrchardSync(); }
      return;
    }
    if (!receipt.rbf) return;
    setRbfBusy(true);
    setRbfError(undefined);
    try {
      const controller = controllerRef.current;
      await controller?.waitForIdle();
      const current = controller?.getState();
      if (
        !controller ||
        !current?.record?.snapshot ||
        current.status !== 'ready' ||
        current.record.status !== 'fresh'
      ) {
        throw Object.assign(new Error('FRESH_SYNC_REQUIRED'), {
          code: 'FRESH_SYNC_REQUIRED',
        });
      }
      if (
        !walletTransactionIsUnconfirmed(current.record.snapshot, receipt.txid)
      ) {
        throw new TransparentSendError('rbf-transaction-confirmed');
      }
      const replacement = await buildTransparentRbfCancellation({
        sessionId: summary.sessionId,
        snapshot: receipt.rbf.sourceSnapshot,
        original: receipt.rbf.original,
        returnAddress: receipt.rbf.returnAddress,
        signPsbt,
        feePerVbyte: rbfQuote.feePerVbyte,
      });
      if (
        replacement.feeSats !== rbfQuote.feeSats ||
        replacement.walletOutputs[0]?.valueSats !== rbfQuote.outputSats
      ) {
        throw new TransparentSendError('rbf-replacement-fee');
      }
      const replacementTxid = await controller.broadcastReplacementTransaction(
        replacement.hex,
        replacement.txid,
        acceptedTransaction(receipt.txid, receipt.rbf.original),
        {
          inputs: replacement.walletInputs,
          outputs: replacement.walletOutputs,
        },
      );
      const replacementTransaction: AcceptedTransparentTransaction = {
        txid: replacementTxid,
        inputs: replacement.walletInputs,
        outputs: replacement.walletOutputs,
      };
      setBroadcastReceipt({
        txid: replacementTxid,
        watchAddresses: acceptedTransactionAddresses(replacementTransaction),
        replacementOf: receipt.txid,
      });
      setRbfQuote(undefined);
    } catch (caught: unknown) {
      setRbfError(translateWalletError(caught, t));
    } finally {
      setRbfBusy(false);
    }
  }

  async function previewConsolidation() {
    setSendBusy(true);
    setSendError(undefined);
    setSendPreview(undefined);
    setPreparedSend(undefined);
    setPreparedConsolidation(undefined);
    setBroadcastedConsolidationTxids([]);
    try {
      const feePerVbyte = parseFeeRate();
      const context = await ensureTaprootReturnAddress();
      const plan = planTransparentConsolidation({
        snapshot: context.snapshot,
        toAddress: context.returnAddress,
        feePerVbyte,
      });
      setConsolidationPreview({
        plan,
        feePerVbyte,
        changeAddress: context.returnAddress,
        scannedAt: context.snapshot.scannedAt,
      });
    } catch (caught: unknown) {
      setConsolidationPreview(undefined);
      setSendError(translateWalletError(caught, t));
    } finally {
      setSendBusy(false);
    }
  }

  async function signConsolidation() {
    if (!consolidationPreview) return;
    setSendBusy(true);
    setSendError(undefined);
    try {
      const controller = controllerRef.current;
      await controller?.waitForIdle();
      const current = controller?.getState();
      if (
        current?.status !== 'ready' ||
        current.record?.status !== 'fresh' ||
        current.record.snapshot.scannedAt !== consolidationPreview.scannedAt
      ) {
        throw Object.assign(new Error('SNAPSHOT_CHANGED'), {
          code: 'SNAPSHOT_CHANGED',
        });
      }
      const prepared = await buildTransparentConsolidation({
        sessionId: summary.sessionId,
        snapshot: current.record.snapshot,
        toAddress: consolidationPreview.changeAddress,
        signPsbt,
        feePerVbyte: consolidationPreview.feePerVbyte,
      });
      if (
        prepared.inputCount !== consolidationPreview.plan.inputCount ||
        prepared.outputCount !== consolidationPreview.plan.outputCount ||
        prepared.totalFeeSats !== consolidationPreview.plan.totalFeeSats
      ) {
        throw new TransparentSendError('signed-transaction-mismatch');
      }
      setPreparedConsolidation(prepared);
    } catch (caught: unknown) {
      setPreparedConsolidation(undefined);
      setSendError(translateWalletError(caught, t));
    } finally {
      setSendBusy(false);
    }
  }

  async function broadcastNextConsolidation() {
    if (!preparedConsolidation) return;
    const transaction = preparedConsolidation.transactions.find(
      ({ txid }) => !broadcastedConsolidationTxids.includes(txid),
    );
    if (!transaction) return;
    setSendBusy(true);
    setSendError(undefined);
    try {
      const txid = await controllerRef.current?.broadcastTransaction(
        transaction.hex,
        transaction.txid,
        {
          inputs: transaction.walletInputs,
          outputs: transaction.walletOutputs,
        },
      );
      if (!txid) {
        throw Object.assign(new Error('BROADCAST_NO_TXID'), {
          code: 'BROADCAST_NO_TXID',
        });
      }
      setActiveView('home');
      setRbfQuote(undefined);
      setRbfError(undefined);
      setBroadcastReceipt({
        txid,
        watchAddresses: acceptedTransactionAddresses({
          txid,
          inputs: transaction.walletInputs,
          outputs: transaction.walletOutputs,
        }),
      });
      const completed = [...broadcastedConsolidationTxids, txid];
      setBroadcastedConsolidationTxids(completed);
      setNotice(undefined);
    } catch (caught: unknown) {
      setSendError(translateWalletError(caught, t));
    } finally {
      setSendBusy(false);
    }
  }

  async function recoverRange(
    event: SyntheticEvent<HTMLFormElement, SubmitEvent>,
  ) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const accountValue = form.get('account');
    const accountKeyValue = form.get('accountKey');
    const branchValue = form.get('branch');
    const fromIndexValue = form.get('fromIndex');
    const toIndexValue = form.get('toIndex');
    if (
      typeof accountValue !== 'string' ||
      typeof accountKeyValue !== 'string' ||
      typeof branchValue !== 'string' ||
      typeof fromIndexValue !== 'string' ||
      typeof toIndexValue !== 'string'
    ) {
      setLocalError(t('errors.recoveryFormIncomplete'));
      return;
    }
    const account = Number(accountValue) as 0 | 1;
    const accountKey = accountKeyValue as HdAccountKey;
    const branch = branchValue as HdBranch;
    const fromIndex = Number(fromIndexValue);
    const toIndex = Number(toIndexValue);
    if (
      (account !== 0 && account !== 1) ||
      !HD_ACCOUNT_TEMPLATES.some((template) => template.key === accountKey) ||
      (branch !== 'external' && branch !== 'internal') ||
      !Number.isSafeInteger(fromIndex) ||
      !Number.isSafeInteger(toIndex) ||
      fromIndex < 0 ||
      toIndex < fromIndex ||
      toIndex > 9_999 ||
      toIndex - fromIndex + 1 > 250
    ) {
      setLocalError(t('errors.recoveryRange'));
      return;
    }
    setRecoveryBusy(true);
    setLocalError(undefined);
    setNotice(undefined);
    try {
      const state = await controllerRef.current?.recoverRanges([
        { account, accountKey, branch, fromIndex, toIndex },
      ]);
      setNotice(
        state?.status === 'ready'
          ? t('notice.rangeInspected', { from: fromIndex, to: toIndex })
          : t('notice.rangeStale'),
      );
    } catch (caught: unknown) {
      setLocalError(translateWalletError(caught, t));
    } finally {
      setRecoveryBusy(false);
    }
  }

  const coverage =
    snapshot?.coverage.filter((item) => item.mode === 'gap') ?? [];
  const receiveAvailable = orchardEnabled
    ? summary.hd || Boolean(singleKeyAddress)
    : Boolean(receiveAddress);
  const navigation = [
    { key: 'home' as const, label: t('nav.home'), icon: House },
    ...(receiveAvailable
      ? [
          {
            key: 'receive' as const,
            label: t('nav.receive'),
            icon: ArrowDownToLine,
          },
        ]
      : []),
    { key: 'send' as const, label: t('nav.send'), icon: ArrowUpRight },
    { key: 'utxos' as const, label: t(showOrchard ? 'nav.utxos' : 'nav.transparentUtxos'), icon: Database },
    { key: 'settings' as const, label: t('nav.settings'), icon: Settings },
  ];

  async function revealRecoveryPhrase() {
    if (summary.source === 'email-credentials' && backupPassword.length === 0) {
      setBackupError(t('backup.passwordRequired'));
      return;
    }
    setBackupBusy(true);
    setBackupError(undefined);
    try {
      setRevealedMnemonic(
        await revealMnemonic(
          summary.source === 'email-credentials' ? backupPassword : undefined,
        ),
      );
    } catch (caught: unknown) {
      setRevealedMnemonic(undefined);
      setBackupError(translateWalletError(caught, t, 'local'));
    } finally {
      setBackupPassword('');
      setBackupPasswordVisible(false);
      setBackupBusy(false);
    }
  }

  function hideRecoveryPhrase() {
    setRevealedMnemonic(undefined);
    setBackupRevealRequested(false);
    setBackupPassword('');
    setBackupPasswordVisible(false);
    setBackupError(undefined);
  }

  const maxNotice = !transparentSendSelected && orchardMaxNotice && orchardBalance &&
    !orchardBalance.pendingOutgoingSats && (customFeeEnabled || quotedFee?.rate === orchardMaxNotice.rate) &&
    orchardMaxNotice.notes.length === orchardBalance.availableNotes.length &&
    orchardBalance.availableNotes.every((note, i) =>
      note.position === orchardMaxNotice.notes[i].position && note.valueSats === orchardMaxNotice.notes[i].valueSats)
    ? orchardMaxNotice : undefined;
  const recipientFields = activeView === 'send' && recipients.map((recipient, index) => (
    <div
      key={recipient.id}
      className="grid gap-3 rounded-2xl border border-white/8 bg-slate-950/45 p-3.5 lg:grid-cols-[minmax(0,1fr)_14rem_auto]"
    >
      <label className="text-xs font-semibold text-slate-300">
        {t('send.recipient', { index: index + 1 })}
        <input
          className={`${INPUT_CLASS} max-sm:placeholder:text-xs`}
          value={recipient.address}
          ref={(element) => {
            if (element) {
              recipientAddressRefs.current[recipient.id] =
                element;
            } else {
              delete recipientAddressRefs.current[recipient.id];
            }
          }}
          spellCheck={false}
          autoComplete="off"
          placeholder={t('send.addressPlaceholder')}
          required
          onChange={(event) =>
            updateRecipient(
              recipient.id,
              'address',
              event.currentTarget.value,
            )
          }
        />
      </label>
      <label className="text-xs font-semibold text-slate-300">
        {t('send.amount')}
        <div className="relative">
          <input
            className={`${INPUT_CLASS} pr-16 font-mono`}
            value={recipient.amount}
            aria-describedby={maxNotice?.recipientId === recipient.id ? `orchard-max-${recipient.id}` : undefined}
            inputMode="decimal"
            placeholder={t('send.amountPlaceholder')}
            required
            onChange={(event) =>
              updateRecipient(
                recipient.id,
                'amount',
                event.currentTarget.value,
              )
            }
          />
          <button
            type="button"
            aria-label={`${t('send.max')} · ${t('send.recipient', { index: index + 1 })}`}
            className="absolute right-2 top-1/2 mt-1 min-h-8 min-w-10 -translate-y-1/2 rounded-md px-2 py-1 text-[10px] font-bold text-sky-200 hover:bg-sky-300/10 disabled:cursor-not-allowed disabled:opacity-40"
            disabled={
              !feeReady || sendBusy || (transparentSendSelected ? !snapshot.spendableSats : !orchardFresh || Boolean(orchardBalance?.pendingOutgoingSats))
            }
            onClick={() => void applyMax(index)}
          >
            {t('send.max')}
          </button>
        </div>
      </label>
      <div className="flex items-end justify-end">
        <Button
          aria-label={t('send.removeRecipient', {
            index: index + 1,
          })}
          disabled={recipients.length === 1 || sendBusy}
          size="icon"
          type="button"
          variant="ghost"
          onClick={() => {
            setRecipients((current) =>
              current.filter(
                (candidate) => candidate.id !== recipient.id,
              ),
            );
            invalidateSend();
          }}
        >
          <Trash2 aria-hidden="true" />
        </Button>
      </div>
      {maxNotice?.recipientId === recipient.id ? (
        <div className="space-y-2 rounded-xl border border-amber-300/25 bg-amber-300/5 p-3 text-sm text-amber-100 lg:col-span-full">
          <output id={`orchard-max-${recipient.id}`} className="block">
            {t('noteMerge.maxLimited', { count: maxNotice.limit.usedNotes, amount: formatNitoAmount(maxNotice.limit.remainingSats, { language }) })}
          </output>
          {!wave ? (
            <Button type="button" variant="outline" disabled={!orchardFresh || !feeReady || sendBusy} onClick={() => void reviewMaxConsolidation()}>
              {t('noteMerge.action')}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  ));

  const sendControls = activeView === 'send' && (
    <div className="flex flex-wrap items-start justify-between gap-3">
      {recipients.length < MAX_SEND_RECIPIENTS ? (
        <Button
          disabled={sendBusy}
          type="button"
          variant="outline"
          onClick={() => {
            const recipientId = nextRecipientIdRef.current;
            setRecipients((current) => [
              ...current,
              {
                id: recipientId,
                address: '',
                amount: '',
              },
            ]);
            nextRecipientIdRef.current = recipientId + 1;
            pendingRecipientFocusRef.current = recipientId;
            invalidateSend();
          }}
        >
          <Plus data-icon="inline-start" />
          {t('send.addRecipient')}
        </Button>
      ) : (
        <span />
      )}
      <div className="w-full max-w-sm rounded-xl border border-white/8 bg-slate-950/35 px-3 py-2.5 text-xs sm:w-auto sm:min-w-72">
        <div className="flex items-center justify-between gap-4">
          <div>
            <p className="font-semibold text-slate-300">
              {t('send.networkFees')}
            </p>
            <p className="mt-1 text-slate-500">
              {customFeeEnabled
                ? `${feeRate || '—'} sats/vByte · ${t('send.customValue')}`
                : `${quotedFee?.fallback ? t('send.fallbackFee') : t('send.automatic')} · ${quotedFee?.rate.toString() ?? '…'} sats/vByte`}
            </p>
          </div>
          <Badge
            variant="outline"
            className="border-emerald-300/20 text-emerald-200"
          >
            {customFeeEnabled ? t('send.expert') : t('send.auto')}
          </Badge>
        </div>
        <details className="mt-2 border-t border-white/[0.06] pt-2">
          <summary className="cursor-pointer select-none font-semibold text-slate-500 hover:text-slate-300">
            {t('send.advanced')}
          </summary>
          <label className="mt-3 flex cursor-pointer items-start gap-2 text-slate-400">
            <input
              checked={customFeeEnabled}
              className="mt-0.5 size-4 accent-sky-400"
              type="checkbox"
              onChange={(event) => {
                setCustomFeeEnabled(event.currentTarget.checked);
                setFeeRate(DEFAULT_FEE_PER_VBYTE.toString());
                invalidateSend();
              }}
            />
            <span>
              {t('send.manual')}
              <span className="mt-1 block text-[10px] leading-4 text-amber-100/60">
                {t('send.manualWarning')}
              </span>
            </span>
          </label>
          {customFeeEnabled ? (
            <label className="mt-3 block font-semibold text-slate-300">
              {t('send.customFee')}
              <input
                className={INPUT_CLASS}
                value={feeRate}
                inputMode="numeric"
                min="1"
                max="10000"
                placeholder={t('send.feePlaceholder')}
                type="number"
                required
                onChange={(event) => {
                  setFeeRate(event.currentTarget.value);
                  invalidateSend();
                }}
              />
            </label>
          ) : null}
        </details>
      </div>
    </div>
  );

  return (
    <div className="aurora-dashboard">
      {manualSyncCooldownOpen ? (
        <ManualSyncCooldownDialog
          onClose={() => setManualSyncCooldownOpen(false)}
          onSynchronize={() => void runManualWalletSync()}
          secondsRemaining={manualSyncCooldownSeconds}
        />
      ) : null}
      {broadcastReceipt && (!broadcastReceipt.orchard || showOrchard) ? (
        <TransactionBroadcastDialog
          chain={chain}
          busy={rbfBusy}
          canAttemptRbf={canAttemptRbf}
          error={rbfError}
          isConfirmed={broadcastIsConfirmed}
          originalIsConfirmed={broadcastOriginalIsConfirmed}
          onCancelRbf={() => {
            setRbfQuote(undefined);
            setRbfError(undefined);
          }}
          onClose={closeBroadcastDialog}
          onConfirmRbf={() => void broadcastRbfCancellation()}
          onPrepareRbf={() => void prepareRbfCancellation()}
          quote={rbfQuote}
          receipt={broadcastReceipt}
        />
      ) : null}
      <div className="aurora-dashboard-grid">
        <aside className="aurora-sidebar">
          <div className="aurora-session-card glass-panel subtle-shine flex items-center justify-between gap-3 rounded-3xl p-3.5 sm:p-4">
            <div className="flex items-center gap-3">
              <span className="grid size-10 place-items-center rounded-2xl border border-emerald-300/10 bg-emerald-300/[0.07] text-emerald-200">
                <ShieldCheck className="size-4" aria-hidden="true" />
              </span>
              <div className="min-w-0">
                <p className="text-sm font-black tracking-tight text-white">
                  {t(sourceLabelKey(summary))}
                  {chain === 'testnet' ? (
                    <span className="ml-2 text-xs text-amber-300 uppercase">{t('settings.testnet')}</span>
                  ) : null}
                </p>
                <output
                  aria-live="polite"
                  className={`mt-1 flex items-center gap-1.5 text-[11px] font-semibold tabular-nums ${networkTextTone(network)}`}
                >
                  <span
                    className="size-1.5 shrink-0 rounded-full bg-current"
                    aria-hidden="true"
                  />
                  <span className="min-w-0 break-words leading-relaxed">
                    {walletNetworkStatusLabel({
                      status: networkLabel(network, t),
                      blockHeight: network?.blockHeight ?? 0,
                      language,
                      t,
                    })}
                  </span>
                </output>
              </div>
            </div>
            <WalletSessionActions
              placement="card"
              onLock={onLock}
              onRefresh={() => void runManualWalletSync()}
            />
          </div>

          <nav
            aria-label={t('nav.aria')}
            className="aurora-nav grid gap-1 rounded-3xl p-1.5 sm:gap-1.5"
            style={{
              gridTemplateColumns: `repeat(${navigation.length}, minmax(0, 1fr))`,
            }}
          >
            {navigation.map(({ key, label, icon: Icon }) => (
              <button
                key={key}
                type="button"
                aria-label={label}
                aria-current={activeView === key ? 'page' : undefined}
                onClick={() => setActiveView(key)}
                className={`aurora-nav-item group/nav flex min-h-14 min-w-0 flex-col items-center justify-center gap-1 rounded-2xl border px-0.5 py-2 text-[9px] font-bold tracking-tight outline-none transition-all duration-200 min-[375px]:text-[10px] sm:text-xs ${activeView === key ? 'border-sky-200/35 bg-gradient-to-r from-[#075fc9] via-[#0a82ee] to-[#075fc9] text-white shadow-[0_10px_30px_rgba(0,111,255,0.24),inset_0_1px_rgba(255,255,255,0.14)]' : 'border-transparent text-slate-400 hover:-translate-y-0.5 hover:border-sky-200/15 hover:bg-white/[0.045] hover:text-slate-100 focus-visible:ring-4 focus-visible:ring-sky-300/15'}`}
              >
                <Icon
                  className="size-4 shrink-0 transition-transform duration-200 group-hover/nav:scale-110"
                  aria-hidden="true"
                />
                <span className="max-w-full hyphens-auto text-center leading-tight [overflow-wrap:anywhere]">
                  {label}
                </span>
              </button>
            ))}
            <WalletSessionActions
              placement="sidebar"
              onLock={onLock}
              onRefresh={() => void runManualWalletSync()}
            />
          </nav>
        </aside>

        <div className="aurora-view-stack space-y-5">
          {localError || network?.errorCode ? (
            <div
              role="alert"
              className="flex gap-3 rounded-xl border border-red-300/25 bg-red-300/[0.06] p-3 text-sm text-red-100"
            >
              <CircleAlert
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              {localError ?? translateNetworkError(network?.errorCode, t)}
            </div>
          ) : null}
          {notice && !(orchardSyncFailed && notice === t('wallet.refreshComplete')) ? (
            <div className="flex gap-3 rounded-xl border border-emerald-300/20 bg-emerald-300/[0.045] p-3 text-sm text-emerald-100">
              <ShieldCheck
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              {notice}
            </div>
          ) : null}
          {showOrchard && (orchardSyncFailed || keyStatus === 'failed') ? (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-300/25 bg-slate-950/75 p-3 text-sm text-amber-100">
              <p role="alert">{t('orchard.syncFailed')}</p>
              <Button type="button" variant="outline" onClick={() => {
                if (keyStatus === 'failed') setKeyAttempt(attempt => attempt + 1);
                requestOrchardSync();
              }}>
                {t('scan.retry')}
              </Button>
            </div>
          ) : null}
          {activeView === 'settings' ? (
            <Card className="glass-panel border-white/[0.08] bg-transparent py-0">
              <CardHeader className="px-5 pt-5">
                <CardTitle className="text-base text-white">
                  {t('settings.session')}
                </CardTitle>
              </CardHeader>
              <CardContent className="px-5 pb-5">
                <div className="divide-y divide-white/[0.06] text-sm">
                  <div className="flex flex-col items-stretch gap-2 py-3 first:pt-0 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                    <label
                      className="text-slate-500"
                      htmlFor="auto-lock-minutes"
                    >
                      {t('settings.lock')}
                    </label>
                    <select
                      id="auto-lock-minutes"
                      aria-label={t('settings.lock')}
                      className="min-h-10 w-full rounded-xl border border-white/10 bg-[#050d1a] px-3 text-sm font-semibold text-slate-100 outline-none transition hover:border-sky-200/20 focus:border-sky-300/50 focus:ring-4 focus:ring-sky-300/10 sm:w-auto"
                      value={autoLockMinutes}
                      onChange={(event) => {
                        const minutes = Number(event.currentTarget.value);
                        if (isAutoLockMinutes(minutes)) {
                          onAutoLockMinutesChange(minutes);
                        }
                      }}
                    >
                      {AUTO_LOCK_MINUTE_OPTIONS.map((minutes) => (
                        <option key={minutes} value={minutes}>
                          {minutes === 0
                            ? t('settings.never')
                            : t('settings.minutes', { minutes })}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="flex flex-col items-stretch gap-2 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                    <label
                      className="text-slate-500"
                      htmlFor="background-lock-seconds"
                    >
                      {t('settings.backgroundLock')}
                    </label>
                    <select
                      id="background-lock-seconds"
                      aria-label={t('settings.backgroundLock')}
                      className="min-h-10 w-full rounded-xl border border-white/10 bg-[#050d1a] px-3 text-sm font-semibold text-slate-100 outline-none transition hover:border-sky-200/20 focus:border-sky-300/50 focus:ring-4 focus:ring-sky-300/10 sm:w-auto"
                      value={backgroundLockSeconds}
                      onChange={(event) => {
                        const seconds = Number(event.currentTarget.value);
                        if (isBackgroundLockSeconds(seconds)) {
                          onBackgroundLockSecondsChange(seconds);
                        }
                      }}
                    >
                      {BACKGROUND_LOCK_SECOND_OPTIONS.map((seconds) => (
                        <option key={seconds} value={seconds}>
                          {seconds === 0
                            ? t('settings.never')
                            : t('settings.seconds', { seconds })}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </CardContent>
            </Card>
          ) : null}
          {activeView === 'settings' &&
          offersRecoveryPhraseInSettings(summary.source) ? (
            <Card className="overflow-visible border border-amber-300/15 bg-amber-300/[0.025] py-0">
              <CardHeader className="px-5 pt-5">
                <div>
                  <p className="text-xs font-bold uppercase tracking-[0.14em] text-amber-200">
                    {t('backup.label')}
                  </p>
                  <div className="mt-2 flex items-center gap-2">
                    <CardTitle className="text-base text-white">
                      {t('backup.recoveryPhrase', {
                        count: summary.wordCount ?? 24,
                      })}
                    </CardTitle>
                    <InfoTip label={t('backup.infoLabel')}>
                      {t('backup.compatibility')}
                    </InfoTip>
                  </div>
                </div>
              </CardHeader>
              <CardContent className="px-5 pb-5">
                {!revealedMnemonic &&
                summary.source === 'email-credentials' &&
                !backupRevealRequested ? (
                  <div className="flex justify-end">
                    <Button
                      type="button"
                      variant="outline"
                      onClick={() => {
                        setBackupRevealRequested(true);
                        setBackupError(undefined);
                      }}
                    >
                      <Eye data-icon="inline-start" />
                      {t('backup.showPhrase')}
                    </Button>
                  </div>
                ) : !revealedMnemonic &&
                  summary.source === 'email-credentials' ? (
                  <LocalizedForm
                    className="rounded-2xl border border-amber-300/15 bg-slate-950/55 p-4"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void revealRecoveryPhrase();
                    }}
                  >
                    <label className="text-xs font-semibold text-slate-300">
                      {t('backup.confirmPassword')}
                      <span className="relative mt-2 block">
                        <input
                          autoComplete="current-password"
                          className={`${INPUT_CLASS} mt-0 pr-12`}
                          name="backupPassword"
                          placeholder={t('backup.passwordPlaceholder')}
                          type={backupPasswordVisible ? 'text' : 'password'}
                          value={backupPassword}
                          onChange={(event) => {
                            setBackupPassword(event.currentTarget.value);
                            setBackupError(undefined);
                          }}
                        />
                        <button
                          type="button"
                          aria-label={t(
                            backupPasswordVisible
                              ? 'common.hideField'
                              : 'common.showField',
                            { label: t('access.passwordLabel') },
                          )}
                          aria-pressed={backupPasswordVisible}
                          className="absolute inset-y-0 right-1 grid w-10 place-items-center rounded-lg text-slate-500 transition hover:bg-white/[0.05] hover:text-slate-200"
                          onClick={() =>
                            setBackupPasswordVisible((visible) => !visible)
                          }
                        >
                          {backupPasswordVisible ? (
                            <EyeOff className="size-4" />
                          ) : (
                            <Eye className="size-4" />
                          )}
                        </button>
                      </span>
                    </label>
                    <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
                      <Button
                        disabled={backupBusy}
                        type="button"
                        variant="ghost"
                        onClick={() => {
                          setBackupRevealRequested(false);
                          setBackupPassword('');
                          setBackupPasswordVisible(false);
                          setBackupError(undefined);
                        }}
                      >
                        {t('common.cancel')}
                      </Button>
                      <Button
                        disabled={backupBusy || backupPassword.length === 0}
                        type="submit"
                      >
                        {backupBusy ? (
                          <LoaderCircle
                            className="animate-spin"
                            data-icon="inline-start"
                          />
                        ) : (
                          <Eye data-icon="inline-start" />
                        )}
                        {t('backup.verifyShow')}
                      </Button>
                    </div>
                  </LocalizedForm>
                ) : !revealedMnemonic ? (
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <p className="text-xs leading-5 text-slate-500">
                      {t('backup.explicitReveal')}
                    </p>
                    <Button
                      disabled={backupBusy}
                      type="button"
                      variant="outline"
                      onClick={() => void revealRecoveryPhrase()}
                    >
                      {backupBusy ? (
                        <LoaderCircle
                          className="animate-spin"
                          data-icon="inline-start"
                        />
                      ) : (
                        <Eye data-icon="inline-start" />
                      )}
                      {t('backup.revealLocal')}
                    </Button>
                  </div>
                ) : (
                  <div className="rounded-xl border border-amber-300/20 bg-slate-950/65 p-4">
                    <ol className="grid gap-2 sm:grid-cols-3 lg:grid-cols-4">
                      {revealedMnemonic.mnemonic
                        .split(' ')
                        .map((word, index) => (
                          <li
                            key={`${index}-${word}`}
                            className="rounded-lg border border-white/8 bg-slate-950/75 px-3 py-2 font-mono text-sm text-slate-100"
                          >
                            <span className="mr-2 text-[10px] text-slate-600">
                              {index + 1}
                            </span>
                            {word}
                          </li>
                        ))}
                    </ol>
                    <RecoveryPhraseCopy
                      description={t('backup.autoHide')}
                      mnemonic={revealedMnemonic.mnemonic}
                      secondaryAction={
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={hideRecoveryPhrase}
                        >
                          <EyeOff data-icon="inline-start" />
                          {t('common.hide')}
                        </Button>
                      }
                    />
                  </div>
                )}
                {backupError ? (
                  <p
                    role="alert"
                    className="mt-3 text-xs leading-5 text-red-200"
                  >
                    {backupError}
                  </p>
                ) : null}
              </CardContent>
            </Card>
          ) : null}

          {activeView === 'settings' && showOrchard ? (
            <OrchardThreadSettings />
          ) : null}
          {activeView === 'settings' ? (
            <SyncCacheSettings cache={cache} show={showCache}
              busy={networkSwitchBusy || backupBusy || recoveryBusy || manualSyncInProgress ||
                Boolean(revealedMnemonic || preparedSend || preparedConsolidation || orchardBalance?.retryablePayment ||
                  wave?.batches.some(batch => batch.status === 'signed'))} />
          ) : null}

          {activeView === 'home' ? (
            <div className="aurora-home-view grid gap-5">
              <Card className="aurora-balance-hero aurora-card-glint glass-panel relative bg-transparent py-0" data-chain={chain}>
                <div className="aurora-hero-scene" aria-hidden="true">
                  <Image
                    alt=""
                    className="aurora-hero-logo"
                    height={270}
                    src={WALLET_NETWORK_LOGOS[chain]}
                    width={270}
                  />
                </div>
                <CardContent className="aurora-balance-content relative flex flex-1 flex-col px-7 pb-7 sm:px-10 sm:pb-10">
                  {chain === 'testnet' && (
                    <div className="absolute right-3 top-3 z-10 flex items-center gap-1.5 sm:right-5 sm:top-5">
                      <a
                        className={buttonVariants({ variant: 'outline', size: 'sm' })}
                        href="https://testnet-faucet.nito.tools/"
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        {t('home.faucet')}
                        <ExternalLink aria-hidden="true" data-icon="inline-end" />
                      </a>
                      <InfoTip label={t('home.faucetInfoLabel')} align="end">
                        {t('home.faucetInfo')}
                      </InfoTip>
                    </div>
                  )}
                  <div className="text-center">
                    <p className="text-xs font-bold uppercase tracking-[0.24em] text-sky-100/70">
                      {t(showOrchard && !orchardBalance ? 'orchard.transparentTotal' : 'home.totalBalance')}
                    </p>
                    <WalletBalance language={language} satoshis={toBigInt(snapshot.balanceSats) + orchardNet} />
                  </div>

                  <div className="mx-auto mt-7 flex max-w-xl flex-wrap justify-center gap-3">
                    {receiveAvailable ? (
                      <Button
                        className="min-w-36 sm:min-w-44"
                        size="lg"
                        type="button"
                        onClick={() => setActiveView('receive')}
                      >
                        <ArrowDownToLine data-icon="inline-start" />
                        {t('nav.receive')}
                      </Button>
                    ) : null}
                    <Button
                      className="min-w-36 sm:min-w-44"
                      size="lg"
                      type="button"
                      variant="outline"
                      onClick={() => setActiveView('send')}
                    >
                      <ArrowUpRight data-icon="inline-start" />
                      {t('nav.send')}
                    </Button>
                  </div>

                  {homeBalance && (homeBalance.showPending || homeBalance.showImmature || pendingOrchardReceipts > ZERO_SATS) ? (
                    <div className="aurora-balance-stats">
                      {homeBalance.showPending ? (
                        <div className="aurora-balance-stat">
                          <p className="text-sm font-semibold text-slate-300">
                            {t(showOrchard ? 'orchard.transparentPending' : 'home.pending', {
                              amount: formatNitoAmount(snapshot.unconfirmedSats, { language }),
                            })}
                          </p>
                        </div>
                      ) : null}
                      {homeBalance.showImmature ? (
                        <div className="aurora-balance-stat flex-col gap-1">
                          <p className="text-sm font-semibold text-amber-100">
                            {t('home.immature', {
                              amount: formatNitoAmount(
                                snapshot.immatureCoinbaseSats,
                                { language },
                              ),
                            })}
                          </p>
                          <p className="text-xs font-medium text-amber-200/70 tabular-nums">
                            {t('home.immatureProgress', {
                              confirmations: homeBalance.immatureConfirmations,
                              required: homeBalance.requiredConfirmations,
                              blocks: homeBalance.immatureBlocksRemaining,
                            })}
                          </p>
                        </div>
                      ) : null}
                      {pendingOrchardReceipts > ZERO_SATS ? (
                        <div className="aurora-balance-stat">
                          <p className="text-sm font-semibold text-slate-300">
                            {t('orchard.pending', { amount: formatNitoAmount(pendingOrchardReceipts, { language }) })}
                          </p>
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                  {showOrchard ? (
                    <div className="mt-auto pt-4">
                      <div className="space-y-3 rounded-2xl border border-sky-300/15 bg-slate-950/55 p-4 text-left text-sm">
                        <dl className="grid gap-3 sm:grid-cols-2">
                          <div>
                            <dt className="text-slate-400">{t('orchard.transparentTotal')}</dt>
                            <dd className="mt-1 break-words font-mono font-semibold text-slate-100">
                              {formatNitoAmount(snapshot.balanceSats, { language })} NITO
                            </dd>
                          </div>
                          {orchardBalance ? (
                            <div>
                              <dt className="text-slate-400">{t('home.orchardBalance')}</dt>
                              <dd className="mt-1 break-words font-mono font-semibold text-slate-100">
                                {formatNitoAmount(orchardBalance.confirmedSats, { language })} NITO
                              </dd>
                            </div>
                          ) : null}
                        </dl>
                        {orchardBalance && !pendingView && !orchardSyncing && (
                          <p className="text-slate-400">{t('orchard.pendingUnavailable')}</p>
                        )}
                        {!orchardFresh && !orchardSyncFailed && keyStatus !== 'failed' && !orchardPaymentBusy ? (
                          <OrchardSyncProgress percent={orchardSyncPercent} />
                        ) : null}
                      </div>
                    </div>
                  ) : null}
                </CardContent>
              </Card>

              {spendableUtxoCount >= 21 ? (
                <Card className="glass-panel overflow-visible border-violet-300/15 bg-transparent py-0">
                  <CardContent className="p-5 sm:p-6">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="flex items-center gap-2">
                        <CardTitle className="text-base text-white">
                          {t('consolidation.title')}
                        </CardTitle>
                        <InfoTip label={t('consolidation.infoLabel')}>
                          {t('consolidation.body')}
                        </InfoTip>
                      </div>
                      <Badge
                        variant="outline"
                        className="border-white/10 text-slate-500"
                      >
                        {t('consolidation.spendable', {
                          count: spendableUtxoCount,
                        })}
                      </Badge>
                    </div>
                    {!consolidationPreview ? (
                      <Button
                        className="mt-4"
                        disabled={!feeReady || sendBusy || network?.status !== 'ready'}
                        type="button"
                        variant="outline"
                        onClick={() => void previewConsolidation()}
                      >
                        {sendBusy ? (
                          <LoaderCircle
                            className="animate-spin"
                            data-icon="inline-start"
                          />
                        ) : (
                          <Database data-icon="inline-start" />
                        )}
                        {t('consolidation.calculate')}
                      </Button>
                    ) : (
                      <div className="mt-4 rounded-xl border border-violet-300/20 bg-violet-300/[0.035] p-4">
                        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                          <SendMetric
                            label={t('consolidation.metricTransactions')}
                            value={String(
                              consolidationPreview.plan.transactions.length,
                            )}
                          />
                          <SendMetric
                            label={t('consolidation.metricInputs')}
                            value={String(consolidationPreview.plan.inputCount)}
                          />
                          <SendMetric
                            label={t('consolidation.metricOutputs')}
                            value={String(
                              consolidationPreview.plan.outputCount,
                            )}
                          />
                          <SendMetric
                            label={t('consolidation.metricFees')}
                            value={`${formatNitoAmount(consolidationPreview.plan.totalFeeSats, { language })} NITO`}
                          />
                        </div>
                        {!preparedConsolidation ? (
                          <div className="mt-4 flex flex-wrap gap-2">
                            <Button
                              ref={consolidationSignButtonRef}
                              disabled={sendBusy}
                              type="button"
                              onClick={() => void signConsolidation()}
                            >
                              {sendBusy ? (
                                <LoaderCircle
                                  className="animate-spin"
                                  data-icon="inline-start"
                                />
                              ) : (
                                <ShieldCheck data-icon="inline-start" />
                              )}
                              {t('consolidation.sign')}
                            </Button>
                            <Button
                              disabled={sendBusy}
                              type="button"
                              variant="outline"
                              onClick={() => setConsolidationPreview(undefined)}
                            >
                              {t('common.cancel')}
                            </Button>
                          </div>
                        ) : (
                          <div className="mt-4">
                            <p className="text-xs leading-5 text-slate-500">
                              {t('consolidation.progress', {
                                current: broadcastedConsolidationTxids.length,
                                total:
                                  preparedConsolidation.transactions.length,
                              })}
                            </p>
                            <div className="mt-3 flex flex-wrap gap-2">
                              <Button
                                ref={consolidationBroadcastButtonRef}
                                disabled={
                                  sendBusy ||
                                  network?.status !== 'ready' ||
                                  broadcastedConsolidationTxids.length >=
                                    preparedConsolidation.transactions.length
                                }
                                type="button"
                                onClick={() =>
                                  void broadcastNextConsolidation()
                                }
                              >
                                {sendBusy ? (
                                  <LoaderCircle
                                    className="animate-spin"
                                    data-icon="inline-start"
                                  />
                                ) : (
                                  <ArrowUpRight data-icon="inline-start" />
                                )}
                                {t('consolidation.broadcastNext')}
                              </Button>
                              <Button
                                disabled={
                                  sendBusy ||
                                  broadcastedConsolidationTxids.length > 0
                                }
                                type="button"
                                variant="outline"
                                onClick={() => {
                                  setPreparedConsolidation(undefined);
                                  setConsolidationPreview(undefined);
                                }}
                              >
                                {t('send.cancelBroadcast')}
                              </Button>
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                    {sendError ? (
                      <div
                        ref={sendErrorRef}
                        className="mt-4 rounded-xl border border-red-300/20 bg-red-300/[0.05] p-3 text-sm leading-5 text-red-100"
                        role="alert"
                      >
                        {sendError}
                      </div>
                    ) : null}
                  </CardContent>
                </Card>
              ) : null}
            </div>
          ) : null}

          {orchard && showOrchard && (activeView === 'home' && (orchardNoteCount >= 11 || wave) || activeView === 'send' && wave) ? (
            <OrchardConsolidationPanel wallet={orchard} wave={wave} chain={chain} count={orchardNoteCount}
              fresh={orchardFresh && feeReady && !orchardPaymentBusy && !orchardBalance?.pendingOutgoingSats}
              draftKey={orchardDraftKey} getFee={() => ({ rate: parseFeeRate(), automatic: !customFeeEnabled })}
              onSync={requestOrchardSync} />
          ) : null}
          {activeView === 'utxos' ? (
            <WalletUtxoList
              chain={chain}
              pendingNotes={showOrchard ? pendingView?.notes : undefined}
              orchardNotes={showOrchard ? orchardBalance?.availableNotes : undefined}
              utxos={snapshot.utxos}
              addresses={snapshot.addresses}
              blockHeight={network?.blockHeight ?? 0}
            />
          ) : null}

          {activeView === 'receive' ? (
            <div className="mx-auto w-full max-w-3xl">
              <Card className="glass-panel border-sky-300/15 bg-transparent py-0">
                <CardHeader className="px-5 pt-5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <p className="text-xs font-bold uppercase tracking-[0.14em] text-sky-300">
                        {t('receive.title')}
                      </p>
                      <div className="mt-2 flex items-center gap-2">
                        <CardTitle className="text-lg text-white">
                          {t('receive.addresses')}
                        </CardTitle>
                        <InfoTip label={t('receive.infoLabel')}>
                          {t(receivingOrchard
                            ? 'orchard.receiveInfo'
                            : summary.hd ? 'receive.hdInfo' : 'receive.singleKeyFormats')}
                          {displayedHdAddress ? (
                            <span className="mt-2 block font-mono text-[10px] text-slate-500">
                              {t('receive.displayedPath', {
                                path: displayedHdAddress.path,
                                index: receiveIndexSuffix,
                              })}
                            </span>
                          ) : null}
                        </InfoTip>
                      </div>
                    </div>
                    {!receivingOrchard && familyFor(selectedFamily).preferred ? (
                      <Badge className="bg-sky-200 text-slate-950">
                        {t('receive.recommended')}
                      </Badge>
                    ) : null}
                  </div>
                </CardHeader>
                <CardContent className="px-5 pb-5">
                  {summary.hd ? (
                    <div className={`grid grid-cols-2 gap-2 ${showOrchard ? 'lg:grid-cols-5' : 'sm:grid-cols-4'}`}>
                      {HD_ACCOUNT_TEMPLATES.map((family) => (
                        <button
                          key={family.key}
                          aria-pressed={receiveFormat === family.key}
                          type="button"
                          onClick={() => selectReceiveFormat(family.key)}
                          className={`group/family min-h-14 rounded-2xl border px-3 py-2 text-left text-xs font-bold transition-all duration-200 hover:-translate-y-0.5 ${
                            receiveFormat === family.key
                              ? 'border-sky-300/40 bg-sky-300/12 text-sky-100'
                              : 'border-white/8 bg-slate-950/45 text-slate-400 hover:border-white/15 hover:bg-white/[0.055] hover:text-slate-200'
                          }`}
                        >
                          <span className="block font-bold">
                            {family.label}
                          </span>
                          {family.preferred ? (
                            <span className="mt-1 block text-[10px] font-semibold text-sky-300/75">
                              {t('receive.recommended')}
                            </span>
                          ) : null}
                        </button>
                      ))}
                      {showOrchard ? (
                        <button
                          aria-pressed={receivingOrchard}
                          className={`min-h-14 rounded-2xl border px-3 py-2 text-left text-xs font-bold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-300 ${
                            receivingOrchard
                              ? 'border-sky-300/40 bg-sky-300/12 text-sky-100'
                              : 'border-white/8 bg-slate-950/45 text-slate-400 hover:border-white/15 hover:text-slate-200'
                          }`}
                          onClick={() => selectReceiveFormat('orchard')}
                          type="button"
                        >
                          {t('orchard.family')}
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    <div className="rounded-xl border border-sky-300/20 bg-sky-300/[0.06] px-3 py-2 text-xs leading-5 text-sky-100">
                      {t('receive.singleKeyInfo')}
                    </div>
                  )}

                  <div
                    id="wallet-receive-address-panel"
                    tabIndex={-1}
                    className="mt-5 min-h-28 rounded-3xl border border-white/8 bg-slate-950/60 p-4 focus-visible:ring-2 focus-visible:ring-sky-300 sm:p-5"
                  >
                    {receiveNeedsConfirmation ? (
                      <div className="space-y-4">
                        <div aria-hidden="true" className="space-y-2 py-2 blur-sm">
                          <div className="h-3 w-5/6 max-w-96 rounded-full bg-sky-200/35" />
                          <div className="h-3 w-2/3 max-w-64 rounded-full bg-sky-200/25" />
                        </div>
                        <p id="wallet-receive-orchard-notice" className="text-sm leading-6 text-slate-300">
                          {t('receive.orchardNotice')}
                        </p>
                        <Button
                          aria-describedby="wallet-receive-orchard-notice"
                          className="h-auto min-h-10 max-w-full whitespace-normal py-2 text-left"
                          onClick={() => {
                            setOrchardReceiveConfirmed(true);
                            requestAnimationFrame(() => document.getElementById('wallet-receive-address-panel')?.focus());
                          }}
                          type="button"
                        >
                          <Eye data-icon="inline-start" />
                          {t('receive.confirmOrchardAddress')}
                        </Button>
                      </div>
                    ) : receiveBusy ? (
                      <div className="flex min-h-20 items-center justify-center gap-2 text-sm text-slate-400">
                        <LoaderCircle className="size-4 animate-spin" />
                        {t('receive.deriving')}
                      </div>
                    ) : receiveAddress && receiveQr ? (
                      <div className="grid items-center gap-4 sm:grid-cols-[minmax(0,1fr)_10rem]">
                        <div>
                          <p className="mb-2 text-xs font-bold uppercase tracking-wide text-slate-400">
                            {receiveLabel}
                            {receiveIndexSuffix}
                          </p>
                          <p className="break-all font-mono text-sm leading-6 text-sky-100">
                            {receiveAddress}
                          </p>
                        </div>
                        <svg
                          aria-labelledby="receive-address-qr-title"
                          className="mx-auto size-40 rounded-2xl border border-white/15 bg-white p-2"
                          shapeRendering="crispEdges"
                          viewBox={`0 0 ${receiveQr.size} ${receiveQr.size}`}
                        >
                          <title id="receive-address-qr-title">
                            {t('receive.qrTitle', { address: receiveAddress })}
                          </title>
                          <rect
                            fill="#ffffff"
                            height={receiveQr.size}
                            width={receiveQr.size}
                          />
                          <path d={receiveQr.path} fill="#020617" />
                        </svg>
                      </div>
                    ) : receivingOrchard && !orchardFresh && !orchardSyncFailed && keyStatus !== 'failed' ? (
                      <div className="flex min-h-20 items-center justify-center text-sm">
                        <OrchardSyncProgress percent={orchardSyncPercent} showSpinner />
                      </div>
                    ) : (
                      <p className="flex min-h-20 items-center justify-center text-sm text-slate-500">
                        {t(receivingOrchard ? 'orchard.receiveUnavailable' : 'receive.syncRequired')}
                      </p>
                    )}
                  </div>

                  {showReceiveAddress ? (
                    <div className="mt-4 flex flex-wrap gap-2">
                      <AddressCopyButton
                        key={receiveAddress}
                        address={receiveAddress}
                        disabled={receiveBusy}
                        onError={setLocalError}
                      />
                      {summary.hd ? (
                        <Button
                          variant="outline"
                          disabled={
                            !snapshot ||
                            receiveBusy ||
                            network?.status !== 'ready' ||
                            (receivingOrchard && !orchardFresh)
                          }
                          onClick={() => void (receivingOrchard ? issueOrchardAddress() : reserveNewAddress())}
                        >
                          {receiveBusy ? (
                            <LoaderCircle
                              className="animate-spin"
                              data-icon="inline-start"
                            />
                          ) : (
                            <RefreshCw data-icon="inline-start" />
                          )}
                          {t('receive.newAddress', { family: receiveLabel })}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </CardContent>
              </Card>
            </div>
          ) : null}

          {activeView === 'settings' && summary.hd ? (
            <Card className="border border-white/8 bg-card/65 py-0">
              <details className="group/details">
                <summary className="flex min-h-16 cursor-pointer list-none items-center justify-between gap-4 px-5 py-4 outline-none transition-colors hover:bg-white/[0.025] focus-visible:ring-4 focus-visible:ring-inset focus-visible:ring-sky-300/10">
                  <div>
                    <CardTitle className="text-base text-white">
                      {t('settings.scanDetails')}
                    </CardTitle>
                    <p className="mt-1 text-xs text-slate-500">
                      {t('settings.scanHint')}
                    </p>
                  </div>
                  <ChevronDown
                    className="size-4 text-slate-500 transition-transform duration-200 group-open/details:rotate-180"
                    aria-hidden="true"
                  />
                </summary>
                <CardContent className="border-t border-white/[0.06] px-5 pt-4 pb-5">
                  <p className="mb-4 text-xs leading-5 text-slate-500">
                    {t('settings.scanDescription')}
                  </p>
                  {summary.hd && coverage.length > 0 ? (
                    <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                      {coverage.map((item) => (
                        <div
                          key={`${item.sequenceKey}:${item.branch}`}
                          className="grid grid-cols-[1fr_auto] gap-3 rounded-xl border border-white/8 bg-slate-950/45 p-3"
                        >
                          <div>
                            <p className="text-xs font-bold text-slate-200">
                              {t('settings.accountCoverage', {
                                account: item.account,
                                family: familyFor(item.accountKey).label,
                              })}
                            </p>
                            <p className="mt-1 text-[10px] text-slate-500">
                              {item.branch === 'external'
                                ? t('settings.externalBranch')
                                : t('settings.internalBranch')}
                            </p>
                          </div>
                          <div className="text-right font-mono text-[10px] text-slate-500">
                            <p>
                              {t('settings.scannedRange', {
                                index: item.highestScannedIndex,
                              })}
                            </p>
                            <p className="mt-1">
                              {t('settings.lastUsed', {
                                index: item.lastUsedIndex,
                              })}
                            </p>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm leading-6 text-slate-500">
                      {summary.hd
                        ? t('settings.coveragePending')
                        : t('settings.singleKeyNoGap')}
                    </p>
                  )}
                </CardContent>
              </details>
            </Card>
          ) : null}

          {activeView === 'send' && hasOrchardFunds ? (
            <div className="glass-panel flex flex-wrap items-center justify-between gap-3 rounded-2xl px-5 py-3">
              <label className="text-sm font-semibold text-slate-200" htmlFor="wallet-send-source">
                {t('orchard.sendSource')}
              </label>
              <select
                className="min-h-11 w-full rounded-xl border border-white/10 bg-[#050d1a] px-3 text-sm text-slate-100 focus-visible:ring-4 focus-visible:ring-sky-300/20 sm:w-auto"
                disabled={sendBusy || orchardPaymentBusy}
                id="wallet-send-source"
                onChange={(event) => {
                  const source = event.currentTarget.value;
                  if (source !== 'orchard' && source !== 'transparent') return;
                  invalidateSend();
                  setSendSource(source);
                }}
                value={sendSource}
              >
                <option value="transparent">{t('orchard.transparentSource')}</option>
                <option value="orchard">{t('orchard.privateSource')}</option>
              </select>
            </div>
          ) : null}
          {activeView === 'send' && orchard && (!transparentSendSelected || showOrchardReceipt) ? (
            <OrchardSend
              confirmedSats={orchardBalance?.confirmedSats}
              calculatingMax={sendBusy}
              error={transparentSendSelected ? undefined : sendError}
              setError={setSendError}
              fresh={orchardFresh}
              recipients={recipients}
              draftKey={orchardDraftKey}
              feeReady={feeReady}
              getFee={() => ({
                rate: parseFeeRate(),
                automatic: !customFeeEnabled,
              })}
              onSent={(txid) => {
                if (!transparentSendSelected) clearRecipients();
                setSendSource('transparent');
                setActiveView('home');
                setBroadcastReceipt({ txid, orchard: true, watchAddresses: [] });
              }}
              onTrack={orchardBalance?.pendingReceipt && (() => {
                const receipt = orchardBalance.pendingReceipt;
                if (receipt) setBroadcastReceipt({ ...receipt, orchard: true, watchAddresses: [] });
              })}
              onBroadcast={requestOrchardSync}
              onBusyChange={setOrchardPaymentBusy}
              pendingOutgoing={Boolean(orchardBalance?.pendingOutgoingSats || wave?.running)}
              retryablePayment={orchardBalance?.retryablePayment}
              wallet={orchard}
            >
              {transparentSendSelected ? null : <>{recipientFields}{sendControls}</>}
            </OrchardSend>
          ) : null}
          {activeView === 'send' && transparentSendSelected ? (
            <Card className="glass-panel border-amber-300/15 bg-transparent py-0">
              <CardHeader className="px-5 pt-5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div>
                    <p className="text-xs font-bold uppercase tracking-[0.14em] text-amber-200">
                      {t('nav.send')}
                    </p>
                    <CardTitle className="mt-2 text-lg text-white">
                      {t('send.title')}
                    </CardTitle>
                  </div>
                  {transparentSendSelected && (
                    <div className="rounded-2xl border border-emerald-300/15 bg-emerald-300/[0.045] px-4 py-2.5 text-right">
                      <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-emerald-200/70">
                        {t('send.spendableBalance')}
                      </p>
                      <p className="mt-1 font-mono text-sm font-bold text-emerald-100">
                        {formatNitoAmount(snapshot.spendableSats, { language })} NITO
                      </p>
                    </div>
                  )}
                </div>
              </CardHeader>
              <CardContent className="px-5 pb-5">
                <LocalizedForm
                  className="space-y-3"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void previewSend();
                  }}
                >
                  {recipientFields}

                  {sendControls}

                  <Button
                    ref={sendPreviewButtonRef}
                    disabled={
                      !transparentSendSelected ||
                      sendBusy ||
                      network?.status !== 'ready' ||
                      !feeReady ||
                      !snapshot?.spendableSats
                    }
                    type="submit"
                  >
                    {sendBusy && !sendPreview ? (
                      <LoaderCircle
                        className="animate-spin"
                        data-icon="inline-start"
                      />
                    ) : (
                      <ArrowUpRight data-icon="inline-start" />
                    )}
                    {t('send.preview')}
                  </Button>
                </LocalizedForm>

                {sendError ? (
                  <div
                    ref={sendErrorRef}
                    role="alert"
                    tabIndex={-1}
                    className="mt-4 rounded-xl border border-red-300/20 bg-red-300/[0.05] p-3 text-sm text-red-100"
                  >
                    {sendError}
                  </div>
                ) : null}

                {sendPreview ? (
                  <div className="mt-4 rounded-2xl border border-sky-300/20 bg-sky-300/[0.035] p-4">
                    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                      <SendMetric
                        label={t('send.metricRecipients')}
                        value={String(sendPreview.outputs.length)}
                      />
                      <SendMetric
                        label={t('send.metricAmount')}
                        value={`${formatNitoAmount(sendPreview.estimate.amountSats, { language })} NITO`}
                      />
                      <SendMetric
                        label={t('send.metricFee')}
                        value={`${formatNitoAmount(sendPreview.estimate.feeSats, { language })} NITO · ${sendPreview.feePerVbyte.toString()} sats/vByte`}
                      />
                      <SendMetric
                        label={t('send.metricInputsOutputs', {
                          inputs: sendPreview.estimate.inputCount,
                          outputs: sendPreview.estimate.outputCount,
                        })}
                        value={`${sendPreview.estimate.inputCount} / ${sendPreview.estimate.outputCount}`}
                      />
                    </div>
                    {!preparedSend ? (
                      <Button
                        ref={sendSignButtonRef}
                        className="mt-4"
                        disabled={sendBusy}
                        type="button"
                        onClick={() => void signSend()}
                      >
                        {sendBusy ? (
                          <LoaderCircle
                            className="animate-spin"
                            data-icon="inline-start"
                          />
                        ) : (
                          <ShieldCheck data-icon="inline-start" />
                        )}
                        {t('send.signAfterReview')}
                      </Button>
                    ) : null}
                  </div>
                ) : null}

                {preparedSend ? (
                  <div className="mt-4 rounded-2xl border border-emerald-300/25 bg-emerald-300/[0.04] p-4">
                    <p className="text-sm font-bold text-emerald-100">
                      {t('send.signedTitle')}
                    </p>
                    {hasOrchardFunds ? (
                      <dl className="mt-2 flex flex-wrap gap-x-2 text-sm">
                        <dt className="text-slate-400">{t('orchard.sendSource')}</dt>
                        <dd className="font-semibold text-emerald-100">{t('orchard.transparentSource')}</dd>
                      </dl>
                    ) : null}
                    <p className="mt-2 break-all font-mono text-xs text-slate-400">
                      {preparedSend.txid}
                    </p>
                    <p className="mt-2 text-xs leading-5 text-slate-500">
                      {t('send.signedSummary', {
                        inputs: preparedSend.inputCount,
                        outputs: preparedSend.outputCount,
                        fee: formatNitoAmount(preparedSend.feeSats, { language }),
                      })}
                    </p>
                    <div className="mt-4 flex flex-wrap gap-2">
                      <Button
                        ref={sendBroadcastButtonRef}
                        disabled={sendBusy || network?.status !== 'ready'}
                        type="button"
                        onClick={() => void broadcastSend()}
                      >
                        {sendBusy ? (
                          <LoaderCircle
                            className="animate-spin"
                            data-icon="inline-start"
                          />
                        ) : (
                          <ArrowUpRight data-icon="inline-start" />
                        )}
                        {t('send.broadcastNow')}
                      </Button>
                      <Button
                        disabled={sendBusy}
                        type="button"
                        variant="outline"
                        onClick={cancelPreparedSend}
                      >
                        {t('send.cancelBroadcast')}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </CardContent>
            </Card>
          ) : null}

          {activeView === 'settings' && summary.hd ? (
            <div className="grid gap-5 xl:grid-cols-2">
              <Card className="border border-violet-300/15 bg-violet-300/[0.025] py-0">
                <details className="group/search">
                  <summary className="flex min-h-16 cursor-pointer list-none items-center justify-between gap-4 px-5 py-4 outline-none transition-colors hover:bg-white/[0.025] focus-visible:ring-4 focus-visible:ring-inset focus-visible:ring-violet-300/10">
                    <div className="flex items-center gap-2">
                      <Search
                        className="size-4 text-violet-200"
                        aria-hidden="true"
                      />
                      <div>
                        <CardTitle className="text-base text-white">
                          {t('settings.addressSearch')}
                        </CardTitle>
                        <p className="mt-1 text-xs text-slate-500">
                          {t('settings.addressSearchHint')}
                        </p>
                      </div>
                    </div>
                    <ChevronDown
                      className="size-4 text-slate-500 transition-transform duration-200 group-open/search:rotate-180"
                      aria-hidden="true"
                    />
                  </summary>
                  <CardContent className="border-t border-white/[0.06] px-5 pt-4 pb-5">
                    <p className="text-xs leading-5 text-slate-500">
                      {t('settings.addressSearchBody')}
                    </p>
                    <LocalizedForm
                      className="mt-4 grid gap-3 sm:grid-cols-2"
                      onSubmit={recoverRange}
                    >
                      <label className="text-xs font-semibold text-slate-300">
                        {t('settings.account')}
                        <select
                          className={INPUT_CLASS}
                          name="account"
                          defaultValue="1"
                        >
                          <option value="0">
                            {t('settings.accountStandard')}
                          </option>
                          <option value="1">{t('settings.accountOne')}</option>
                        </select>
                      </label>
                      <label className="text-xs font-semibold text-slate-300">
                        {t('settings.family')}
                        <select
                          className={INPUT_CLASS}
                          name="accountKey"
                          defaultValue="bech32"
                        >
                          {HD_ACCOUNT_TEMPLATES.map((family) => (
                            <option key={family.key} value={family.key}>
                              {family.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="text-xs font-semibold text-slate-300">
                        {t('settings.branch')}
                        <select
                          className={INPUT_CLASS}
                          name="branch"
                          defaultValue="external"
                        >
                          <option value="external">
                            {t('settings.externalBranch')}
                          </option>
                          <option value="internal">
                            {t('settings.internalBranch')}
                          </option>
                        </select>
                      </label>
                      <div className="grid grid-cols-2 gap-2">
                        <label className="text-xs font-semibold text-slate-300">
                          {t('settings.from')}
                          <input
                            className={INPUT_CLASS}
                            name="fromIndex"
                            type="number"
                            min="0"
                            max="9999"
                            defaultValue="20"
                            placeholder={t('settings.fromPlaceholder')}
                            required
                          />
                        </label>
                        <label className="text-xs font-semibold text-slate-300">
                          {t('settings.to')}
                          <input
                            className={INPUT_CLASS}
                            name="toIndex"
                            type="number"
                            min="0"
                            max="9999"
                            defaultValue="39"
                            placeholder={t('settings.toPlaceholder')}
                            required
                          />
                        </label>
                      </div>
                      <Button
                        className="sm:col-span-2"
                        disabled={recoveryBusy || network?.status !== 'ready'}
                        type="submit"
                      >
                        {recoveryBusy ? (
                          <LoaderCircle
                            className="animate-spin"
                            data-icon="inline-start"
                          />
                        ) : (
                          <Search data-icon="inline-start" />
                        )}
                        {t('settings.inspectSession')}
                      </Button>
                    </LocalizedForm>
                  </CardContent>
                </details>
              </Card>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function AddressCopyButton({
  address,
  disabled,
  onError,
}: {
  address?: string;
  disabled: boolean;
  onError: (error: string | undefined) => void;
}) {
  const { t } = useI18n();
  const attempt = useRef(0);
  const [copied, setCopied] = useState<number>();
  useAutoDismiss(copied, setCopied, 2000);
  useEffect(() => () => { attempt.current += 1; }, []);

  async function copy() {
    if (!address) return;
    const current = ++attempt.current;
    try {
      await navigator.clipboard.writeText(address);
      if (current !== attempt.current) return;
      setCopied(current);
      onError(undefined);
    } catch (error) {
      if (current !== attempt.current) return;
      setCopied(undefined);
      onError(translateWalletError(error, t, 'copy'));
    }
  }

  const Icon = copied ? CheckCircle2 : Copy;
  return (
    <Button
      data-copied={copied !== undefined}
      className="motion-safe:data-[copied=true]:animate-[address-copy-press_180ms_ease-out] motion-reduce:scale-none! motion-reduce:translate-none! motion-reduce:[&_svg]:scale-none!"
      disabled={!address || disabled}
      onClick={copy}
      type="button"
    >
      <Icon aria-hidden="true" data-icon="inline-start" />
      <span aria-live="polite" aria-atomic="true">{t(copied ? 'common.copied' : 'common.copy')}</span>
    </Button>
  );
}

function TransactionBroadcastDialog({
  chain,
  busy,
  canAttemptRbf,
  error,
  isConfirmed,
  originalIsConfirmed,
  onCancelRbf,
  onClose,
  onConfirmRbf,
  onPrepareRbf,
  quote,
  receipt,
}: {
  chain: NitoNetwork;
  busy: boolean;
  canAttemptRbf: boolean;
  error?: string;
  isConfirmed: boolean;
  originalIsConfirmed: boolean;
  onCancelRbf: () => void;
  onClose: () => void;
  onConfirmRbf: () => void;
  onPrepareRbf: () => void;
  quote?: Pick<TransparentRbfCancellationQuote, 'feeSats' | 'originalFeeSats'> | OrchardCancellationQuote;
  receipt: BroadcastReceipt;
}) {
  const { language, t } = useI18n();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const isReplacement = Boolean(receipt.replacementOf);
  const replacementFailed = Boolean(isReplacement && originalIsConfirmed);
  const displayedTxid = replacementFailed
    ? receipt.replacementOf!
    : receipt.txid;
  const trackingComplete = isConfirmed || replacementFailed;
  const progressValue = trackingComplete ? 100 : 67;
  const progressWidth = trackingComplete ? 'w-full' : 'w-2/3';

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [busy, onClose]);

  return (
    <div
      className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-md"
      role="presentation"
    >
      <dialog
        open
        aria-labelledby="transaction-broadcast-title"
        aria-modal="true"
        className="relative m-0 max-h-[calc(100dvh-2rem)] w-full max-w-lg overflow-y-auto rounded-[2rem] border border-sky-200/[0.14] bg-[#071321] p-0 text-slate-100"
      >
        <div className="flex items-start justify-between gap-4 border-b border-white/[0.07] px-5 py-5 sm:px-6">
          <div className="flex min-w-0 items-center gap-3">
            <span
              className={`grid size-11 shrink-0 place-items-center rounded-2xl border ${replacementFailed ? 'border-amber-300/20 bg-amber-300/[0.08] text-amber-200' : 'border-emerald-300/15 bg-emerald-300/[0.08] text-emerald-200'}`}
            >
              {replacementFailed ? (
                <CircleAlert className="size-5" aria-hidden="true" />
              ) : (
                <CheckCircle2 className="size-5" aria-hidden="true" />
              )}
            </span>
            <div className="min-w-0">
              <h2
                className="text-lg font-black tracking-tight text-white"
                id="transaction-broadcast-title"
              >
                {replacementFailed
                  ? t('transaction.rbfFailed')
                  : isReplacement
                    ? isConfirmed
                      ? t('transaction.rbfConfirmed')
                      : t('transaction.rbfAccepted')
                    : t('transaction.broadcasted')}
              </h2>
              <p className="mt-1 text-xs text-slate-500">
                {replacementFailed
                  ? t('transaction.originalConfirmed')
                  : isConfirmed
                    ? t('transaction.confirmed')
                    : t('transaction.awaitingConfirmation')}
              </p>
            </div>
          </div>
          <Button
            ref={closeRef}
            aria-label={t('common.close')}
            disabled={busy}
            size="icon"
            type="button"
            variant="ghost"
            onClick={onClose}
          >
            <X aria-hidden="true" />
          </Button>
        </div>

        <div className="space-y-4 px-5 py-5 sm:px-6 sm:py-6">
          <div className="rounded-2xl border border-white/[0.08] bg-slate-950/55 p-4">
            <p className="text-[10px] font-bold uppercase tracking-[0.14em] text-slate-500">
              {t('transaction.id')}
            </p>
            <a
              className="mt-2 flex items-start gap-2 break-all font-mono text-xs leading-5 text-sky-300 underline decoration-sky-300/30 underline-offset-4 transition hover:text-sky-200 hover:decoration-sky-200 focus-visible:rounded-md focus-visible:outline-none focus-visible:ring-4 focus-visible:ring-sky-300/15"
              href={nitoTransactionExplorerUrl(displayedTxid, chain)}
              rel="noopener noreferrer"
              target="_blank"
            >
              <span>{displayedTxid}</span>
              <ExternalLink
                className="mt-0.5 size-3.5 shrink-0"
                aria-hidden="true"
              />
            </a>
          </div>

          <div className="rounded-2xl border border-white/[0.08] bg-white/[0.018] p-4">
            <progress
              aria-label={t('transaction.confirmationProgress')}
              className="sr-only"
              max={100}
              value={progressValue}
            />
            <div
              aria-hidden="true"
              className="h-2 overflow-hidden rounded-full bg-slate-950/80"
            >
              <div
                className={`h-full rounded-full bg-gradient-to-r transition-[width] duration-700 ${replacementFailed ? 'from-sky-500 via-amber-300 to-amber-400' : 'from-sky-500 via-cyan-300 to-emerald-300'} ${progressWidth}`}
              />
            </div>
            <div className="mt-3 grid grid-cols-3 gap-2 text-[10px] font-bold uppercase tracking-[0.1em]">
              <span className="text-sky-200">
                {t('transaction.progressBroadcast')}
              </span>
              <span className="text-center text-cyan-200">
                {t('transaction.progressMempool')}
              </span>
              <span
                className={`text-right transition-colors ${replacementFailed ? 'text-amber-200' : isConfirmed ? 'text-emerald-200' : 'text-slate-600'}`}
              >
                {t('transaction.progressConfirmed')}
              </span>
            </div>
          </div>

          {isReplacement ? (
            <output
              className={`block rounded-2xl border p-3 text-xs leading-5 ${replacementFailed ? 'border-amber-300/20 bg-amber-300/[0.05] text-amber-100/85' : isConfirmed ? 'border-emerald-300/20 bg-emerald-300/[0.05] text-emerald-100/85' : 'border-sky-300/20 bg-sky-300/[0.04] text-sky-100/85'}`}
            >
              <p>
                {replacementFailed
                  ? t('transaction.rbfFailedBody')
                  : isConfirmed
                    ? t('transaction.rbfConfirmedBody')
                    : t('transaction.rbfAcceptedBody')}
              </p>
            </output>
          ) : null}

          {quote && !trackingComplete ? (
            <div className="rounded-2xl border border-amber-300/20 bg-amber-300/[0.04] p-4">
              <p className="font-bold text-amber-100">
                {t('transaction.rbfConfirmTitle')}
              </p>
              <p className="mt-2 text-xs leading-5 text-slate-400">
                {t('transaction.rbfConfirmBody')}
              </p>
              <div className="mt-4 grid grid-cols-2 gap-3">
                <SendMetric
                  label={t('transaction.originalFee')}
                  value={`${formatNitoAmount(quote.originalFeeSats, { language })} NITO`}
                />
                <SendMetric
                  label={t('transaction.replacementFee')}
                  value={`${formatNitoAmount(quote.feeSats, { language })} NITO`}
                />
              </div>
              <div className="mt-4 flex flex-col gap-2 sm:flex-row">
                <Button
                  className="border border-red-300/20 bg-red-500 text-white hover:bg-red-400"
                  disabled={busy || !canAttemptRbf}
                  type="button"
                  onClick={onConfirmRbf}
                >
                  {busy ? (
                    <LoaderCircle
                      className="animate-spin"
                      data-icon="inline-start"
                    />
                  ) : (
                    <RotateCcw data-icon="inline-start" />
                  )}
                  {t('transaction.rbfConfirmAction')}
                </Button>
                <Button
                  disabled={busy}
                  type="button"
                  variant="outline"
                  onClick={onCancelRbf}
                >
                  {t('common.cancel')}
                </Button>
              </div>
            </div>
          ) : canAttemptRbf ? (
            <div className="flex flex-col gap-3 rounded-2xl border border-white/[0.07] bg-white/[0.018] p-4 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-xs leading-5 text-slate-500">
                {t('transaction.rbfIntro')}
              </p>
              <Button
                className="shrink-0"
                disabled={busy}
                type="button"
                variant="outline"
                onClick={onPrepareRbf}
              >
                {busy ? (
                  <LoaderCircle
                    className="animate-spin"
                    data-icon="inline-start"
                  />
                ) : (
                  <RotateCcw data-icon="inline-start" />
                )}
                {t('transaction.rbfAttempt')}
              </Button>
            </div>
          ) : null}

          {error ? (
            <div
              className="flex gap-3 rounded-xl border border-red-300/20 bg-red-300/[0.05] p-3 text-sm leading-5 text-red-100"
              role="alert"
            >
              <CircleAlert
                className="mt-0.5 size-4 shrink-0"
                aria-hidden="true"
              />
              {error}
            </div>
          ) : null}

          <Button
            className="w-full"
            disabled={busy}
            type="button"
            onClick={onClose}
          >
            {t('common.close')}
          </Button>
        </div>
      </dialog>
    </div>
  );
}

function ManualSyncCooldownDialog({
  onClose,
  onSynchronize,
  secondsRemaining,
}: {
  onClose: () => void;
  onSynchronize: () => void;
  secondsRemaining: number;
}) {
  const { t } = useI18n();
  const waiting = secondsRemaining > 0;
  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center bg-[#020712]/80 p-4 backdrop-blur-sm">
      <dialog
        aria-labelledby="manual-sync-cooldown-title"
        aria-modal="true"
        className="glass-panel relative m-0 max-h-[calc(100dvh-2rem)] w-full max-w-sm overflow-y-auto rounded-3xl border border-sky-200/[0.12] p-0 text-slate-100"
        open
      >
        <div className="p-6">
          <div className="flex items-start gap-3">
            <span className="grid size-10 shrink-0 place-items-center rounded-2xl border border-sky-300/15 bg-sky-300/[0.08] text-sky-200">
              <RefreshCw className="size-4" aria-hidden="true" />
            </span>
            <div>
              <h2
                className="text-base font-black tracking-tight text-white"
                id="manual-sync-cooldown-title"
              >
                {t(
                  waiting
                    ? 'wallet.refreshCooldownTitle'
                    : 'wallet.refreshReadyTitle',
                )}
              </h2>
              <p className="mt-2 text-sm leading-6 text-slate-400">
                {waiting
                  ? t('wallet.refreshCooldownBody', {
                      seconds: secondsRemaining,
                    })
                  : t('wallet.refreshReadyBody')}
              </p>
            </div>
          </div>
          <div className="mt-6 flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              {t('common.close')}
            </Button>
            {!waiting ? (
              <Button type="button" onClick={onSynchronize}>
                <RefreshCw data-icon="inline-start" />
                {t('wallet.refreshNow')}
              </Button>
            ) : null}
          </div>
        </div>
      </dialog>
    </div>
  );
}

function OrchardSyncProgress({ percent, showSpinner = false }: { percent?: number; showSpinner?: boolean }) {
  const { t, language } = useI18n();
  const label = t('orchard.syncing');
  return (
    <div className="w-full space-y-2 text-sky-200">
      <div className="flex items-center justify-between gap-3">
        <output className="flex items-center gap-2">
          {showSpinner && <LoaderCircle aria-hidden="true" className="size-4 shrink-0 motion-safe:animate-spin" />}
          {label}
        </output>
        {percent !== undefined && (
          <span aria-hidden="true" className="shrink-0 font-mono text-xs tabular-nums">
            {new Intl.NumberFormat(language, { style: 'percent' }).format(percent / 100)}
          </span>
        )}
      </div>
      <progress
        aria-label={label}
        className={`wallet-scan-progress orchard-sync-progress block h-1.5 w-full appearance-none overflow-hidden rounded-full ${percent === undefined ? 'orchard-progress-active' : ''}`}
        max={100}
        value={percent}
      />
    </div>
  );
}

function WalletScanGate({
  chain,
  error,
  network,
  onExit,
  onRetry,
  singleKey,
}: {
  chain: NitoNetwork;
  error?: string;
  network?: WalletNetworkState;
  onExit: () => void | Promise<void>;
  onRetry: () => void;
  singleKey: boolean;
}) {
  const { t } = useI18n();
  const percent = network?.syncPercent;
  const failed =
    network?.status === 'error' ||
    network?.status === 'stale' ||
    Boolean(error);
  const phase = networkLabel(network, t);
  return (
    <WalletSyncFrame chain={chain} failed={failed} title={t(failed ? 'scan.failedTitle' : 'scan.title')}>
        {failed || singleKey ? (
          <p className="mx-auto mt-2 max-w-sm text-sm leading-6 text-slate-500">
            {failed ? t('scan.failedBody') : t('scan.singleKeyBody')}
          </p>
        ) : null}

        <progress
          aria-hidden={failed || undefined}
          aria-label={phase}
          className="wallet-scan-progress mt-7 block h-1.5 w-full appearance-none overflow-hidden rounded-full"
          data-failed={failed || undefined}
          max={100}
          value={failed ? 100 : percent}
        />
        <output className="mt-3 block text-center text-xs text-slate-300">{phase}</output>

        {error ? (
          <div
            role="alert"
            className="mt-6 rounded-xl border border-red-300/20 bg-red-300/[0.05] p-3 text-left text-sm leading-6 text-red-100"
          >
            {error}
          </div>
        ) : null}
        {failed ? (
          <div className="mt-5 flex flex-wrap justify-center gap-3">
            <Button type="button" onClick={onRetry}>
              <RefreshCw data-icon="inline-start" />
              {t('scan.retry')}
            </Button>
            <Button type="button" variant="ghost" onClick={() => void onExit()}>
              <LockKeyhole data-icon="inline-start" />
              {t('wallet.exit')}
            </Button>
          </div>
        ) : null}
    </WalletSyncFrame>
  );
}

function SendMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl border border-white/8 bg-slate-950/45 p-3">
      <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-slate-600">
        {label}
      </p>
      <p className="mt-2 font-mono text-sm font-bold text-slate-100">{value}</p>
    </div>
  );
}
