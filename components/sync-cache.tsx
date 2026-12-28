'use client';

import { Database, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react';
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { Button } from './ui/button';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import type { CryptoWorkerClient } from '@/src/crypto/cryptoWorkerClient';
import type { NitoNetwork } from '@/src/network/nitoNetworks';
import { useI18n } from '@/src/i18n';
import {
  CACHE_CHOICE_STORAGE_KEY,
  readCacheChoice,
  rememberCacheChoice,
} from '@/src/security/lockPreferenceStorage';
import {
  allowSyncStorage,
  forgetSyncStorage,
} from '@/src/security/syncCacheStorage';
import { SyncCacheClient } from '@/src/wallet/syncCacheClient';
import type { CacheStatistics } from '@/src/wallet/syncCacheTypes';

type Panel = 'choice' | 'enable' | 'privacy' | 'rebuild' | 'erase';
type Action = 'enable' | 'decline' | 'skip' | 'erase' | 'rebuild';
const actionClass =
  'h-auto min-h-11 whitespace-normal px-4 py-2.5 text-center leading-5';
const linkClass =
  'min-h-11 rounded-xl text-sm font-semibold text-sky-200 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-sky-300';

export function useWalletCache(
  worker: CryptoWorkerClient,
  sessionId: string | undefined,
  network: NitoNetwork,
) {
  const [decision, setDecision] = useState<{
    sessionId?: string;
    grant: string;
  }>();
  const grant = useMemo(
    () =>
      decision && decision.sessionId === sessionId
        ? decision.grant
        : readCacheChoice(),
    [sessionId, decision],
  );
  const [revision, setRevision] = useState(0);
  const [panel, setPanel] = useState<{ sessionId?: string; type: Panel }>();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const cache = useMemo(
    () =>
      sessionId && grant
        ? new SyncCacheClient(worker, sessionId, network, grant, revision)
        : undefined,
    [worker, sessionId, network, grant, revision],
  );
  const current =
    sessionId && grant === undefined
      ? 'choice'
      : panel?.sessionId === sessionId
        ? panel?.type
        : undefined;

  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key !== null && event.key !== CACHE_CHOICE_STORAGE_KEY) return;
      const choice = readCacheChoice();
      if (choice !== grant) cache?.stop();
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [cache, grant, sessionId]);

  function show(next?: Panel) {
    setFailed(false);
    setPanel(next ? { sessionId, type: next } : undefined);
  }
  async function act(action: Action) {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      if (action === 'enable') {
        const token = await allowSyncStorage();
        if (!rememberCacheChoice(token))
          throw new Error('Preferences unavailable.');
        setDecision({ sessionId, grant: token });
      } else if (action === 'rebuild') {
        if (!cache) throw new Error('Cache unavailable.');
        await cache.reset();
      } else {
        if (action === 'erase') {
          await forgetSyncStorage();
          cache?.stop();
        }
        if (action !== 'skip') rememberCacheChoice('');
        setDecision({ sessionId, grant: '' });
      }
      setPanel(undefined);
      setRevision((n) => n + 1);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return {
    cache,
    revision,
    show,
    dialog: current ? (
      <CacheDialog
        key={current}
        panel={current}
        busy={busy}
        failed={failed}
        active={Boolean(sessionId)}
        onAction={act}
        onPanel={show}
      />
    ) : null,
    waiting: current === 'choice',
  };
}

function PrivacyText() {
  const { t } = useI18n();
  return (
    <div className="space-y-3 text-sm leading-6 text-slate-300">
      <p>{t('cache.data')}</p>
      <p>{t('cache.secret')}</p>
      <p>{t('cache.retention')}</p>
      <p>{t('cache.network')}</p>
      <p>{t('cache.risk')}</p>
    </div>
  );
}

function CacheDialog({
  panel,
  busy,
  failed,
  active,
  onAction,
  onPanel,
}: {
  panel: Panel;
  busy: boolean;
  failed: boolean;
  active: boolean;
  onAction: (action: Action) => void;
  onPanel: (panel?: Panel) => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDialogElement>(null);
  const choice = panel === 'choice' || panel === 'enable';
  const Icon =
    panel === 'erase' ? Trash2 : panel === 'rebuild' ? RefreshCw : ShieldCheck;
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  const close = () => {
    if (!busy) {
      if (panel === 'choice') onAction('decline');
      else onPanel();
    }
  };
  return (
    <dialog
      ref={ref}
      aria-labelledby="sync-cache-title"
      aria-describedby={choice ? 'sync-cache-purpose' : undefined}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy && panel === 'choice') onAction('skip');
        else close();
      }}
      className="glass-panel subtle-shine m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-lg overflow-y-auto overscroll-contain rounded-3xl bg-[#031023] p-0 text-slate-100 backdrop:bg-[#020712]/80 backdrop:backdrop-blur-sm"
    >
      <div className="space-y-5 p-5 sm:p-7">
        <div className="flex items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-2xl border border-sky-300/15 bg-sky-300/[0.08] text-sky-200">
            <Icon className="size-5" aria-hidden="true" />
          </span>
          <h2
            className="text-lg font-black tracking-tight text-white"
            id="sync-cache-title"
          >
            {t(
              choice
                ? 'cache.ask'
                : panel === 'privacy'
                  ? 'cache.privacy'
                  : panel === 'rebuild'
                    ? 'cache.rebuild'
                    : 'cache.erase',
            )}
          </h2>
        </div>
        {choice ? (
          <div className="space-y-3 text-sm leading-6 text-slate-300">
            <p id="sync-cache-purpose">{t('cache.purpose')}</p>
            <p>{t('cache.secret')}</p>
            <p className="text-sky-100">{t('cache.choice')}</p>
            <details className="border-t border-sky-200/10">
              <summary className={linkClass + ' cursor-pointer py-2.5'}>
                {t('cache.privacy')}
              </summary>
              <div className="space-y-3">
                <p>{t('cache.data')}</p>
                <p>{t('cache.retention')}</p>
                <p>{t('cache.network')}</p>
                <p>{t('cache.risk')}</p>
              </div>
            </details>
          </div>
        ) : panel === 'privacy' ? (
          <PrivacyText />
        ) : (
          <p className="text-sm leading-6 text-slate-300">
            {t(panel === 'erase' ? 'cache.eraseInfo' : 'cache.rebuildInfo')}
          </p>
        )}
        {active && panel !== 'privacy' && panel !== 'choice' ? (
          <p className="text-sm leading-5 text-amber-200">
            {t('cache.restart')}
          </p>
        ) : null}
        {failed ? (
          <p role="alert" className="text-sm leading-5 text-amber-200">
            {t('cache.failure')}
          </p>
        ) : null}
        <div className="grid gap-3 sm:grid-cols-2" aria-busy={busy}>
          {panel === 'privacy' ? (
            <>
              {!active ? (
                <Button
                  type="button"
                  className={actionClass}
                  variant="outline"
                  onClick={() => onPanel('erase')}
                >
                  {t('cache.erase')}
                </Button>
              ) : null}
              <Button
                type="button"
                className={actionClass + (active ? ' sm:col-span-2' : '')}
                onClick={close}
              >
                {t('common.close')}
              </Button>
            </>
          ) : (
            <>
              <Button
                type="button"
                className={actionClass}
                variant="outline"
                disabled={busy}
                onClick={close}
              >
                {t(panel === 'choice' ? 'cache.decline' : 'common.cancel')}
              </Button>
              <Button
                type="button"
                className={actionClass}
                variant={
                  choice
                    ? 'outline'
                    : panel === 'erase'
                      ? 'destructive'
                      : 'default'
                }
                disabled={busy}
                onClick={() =>
                  onAction(
                    panel === 'erase' || panel === 'rebuild' ? panel : 'enable',
                  )
                }
              >
                {t(
                  choice
                    ? 'cache.enable'
                    : panel === 'erase'
                      ? 'cache.eraseConfirm'
                      : 'cache.rebuildConfirm',
                )}
              </Button>
            </>
          )}
        </div>
      </div>
    </dialog>
  );
}

const emptySubscription = () => () => {};
const off: CacheStatistics = { mode: 'off', bytes: 0 };
const disabled = () => off;
export type CacheControls = Pick<
  ReturnType<typeof useWalletCache>,
  'cache' | 'show'
>;

export function CacheInformation({ show }: Pick<CacheControls, 'show'>) {
  const { t } = useI18n();
  return (
    <div className="text-center">
      <button
        type="button"
        className={linkClass + ' px-3 text-xs'}
        onClick={() => show('privacy')}
      >
        {t('cache.privacy')}
      </button>
    </div>
  );
}

export function SyncCacheSettings({
  cache,
  show,
  busy,
}: CacheControls & { busy: boolean }) {
  const { t, language } = useI18n();
  const stats = useSyncExternalStore(
    cache?.subscribe ?? emptySubscription,
    cache?.getSnapshot ?? disabled,
    disabled,
  );
  const number = new Intl.NumberFormat(language, { maximumFractionDigits: 1 });
  const date =
    stats.updated &&
    new Intl.DateTimeFormat(language, {
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(stats.updated);
  const active = stats.mode === 'active';
  const size =
    stats.bytes > 1024 * 1024
      ? t('cache.mib', { size: number.format(stats.bytes / 1024 / 1024) })
      : t('cache.kib', { size: number.format(stats.bytes / 1024) });
  return (
    <Card className="glass-panel border-white/[0.08] bg-transparent py-0">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2 px-5 pt-5">
        <CardTitle className="flex items-center gap-2 text-base text-white">
          <Database
            className="size-4 shrink-0 text-sky-200"
            aria-hidden="true"
          />
          {t('cache.title')}
        </CardTitle>
        <output
          className={
            active
              ? 'text-xs font-bold text-emerald-200'
              : 'text-xs font-bold text-slate-300'
          }
        >
          {t(
            active
              ? 'cache.active'
              : stats.mode === 'off'
                ? 'cache.off'
                : stats.mode === 'starting'
                  ? 'cache.opening'
                  : 'cache.unavailable',
          )}
        </output>
      </CardHeader>
      <CardContent className="space-y-3 px-5 pb-5">
        <p className="text-sm leading-6 text-slate-300">
          {t(
            active
              ? 'cache.activeInfo'
              : stats.mode === 'unavailable'
                ? 'cache.fallback'
                : 'cache.purpose',
          )}
        </p>
        {stats.recovered ? (
          <p className="text-sm leading-5 text-amber-200">
            {t('cache.recovered')}
          </p>
        ) : null}
        {active && date ? (
          <dl className="grid gap-3 rounded-2xl border border-sky-200/10 bg-[#020b1a]/50 p-4 text-xs leading-5 sm:grid-cols-2 lg:grid-cols-4">
            {[
              [t('cache.saved'), date],
              [t('cache.size'), size],
              [t('cache.transparent'), stats.transparentHeight],
              [t('cache.orchard'), stats.orchardHeight],
            ].map(([label, value]) =>
              value === undefined ? null : (
                <div key={label} className="min-w-0">
                  <dt className="text-slate-400">{label}</dt>
                  <dd className="font-semibold text-slate-100 tabular-nums">
                    {typeof value === 'number' ? number.format(value) : value}
                  </dd>
                </div>
              ),
            )}
          </dl>
        ) : null}
        {active && stats.resumedHeight !== undefined ? (
          <p className="text-xs leading-5 text-emerald-200">
            {t('cache.resumed', { height: number.format(stats.resumedHeight) })}
          </p>
        ) : null}
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
          {cache && stats.mode !== 'off' ? (
            <>
              <Button
                type="button"
                className={actionClass}
                variant="outline"
                disabled={busy || stats.mode === 'starting'}
                onClick={() => show(active ? 'rebuild' : 'enable')}
              >
                <RefreshCw aria-hidden="true" data-icon="inline-start" />
                {t(active ? 'cache.rebuild' : 'cache.enable')}
              </Button>
              <Button
                type="button"
                className={actionClass}
                variant="outline"
                disabled={busy}
                onClick={() => show('erase')}
              >
                <Trash2 aria-hidden="true" data-icon="inline-start" />
                {t('cache.erase')}
              </Button>
            </>
          ) : (
            <Button
              type="button"
              className={actionClass}
              disabled={busy}
              onClick={() => show('enable')}
            >
              {t('cache.enable')}
            </Button>
          )}
          <CacheInformation show={show} />
        </div>
        {busy ? (
          <p className="text-xs leading-5 text-slate-300">{t('cache.busy')}</p>
        ) : null}
      </CardContent>
    </Card>
  );
}
