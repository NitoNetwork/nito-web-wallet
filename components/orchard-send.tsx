'use client';

import { ArrowUpRight, LoaderCircle, ShieldCheck } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { LocalizedForm } from '@/components/localized-form';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useI18n, useResetOnLanguageChange } from '@/src/i18n';
import { translateWalletError } from '@/src/i18nError';
import { formatNitoAmount } from '@/src/ui/formatNito';
import {
  OrchardWalletError,
  type OrchardPaymentQuote,
  type OrchardPreparedPayment,
  type OrchardWallet,
} from '@/src/wallet/orchardWallet';
import { parseNitoAmountToSats } from '@/src/wallet/transparentSend';
import { OrchardConsolidationRequired, type OrchardConsolidationReview } from '@/src/wallet/orchardConsolidation';

export function OrchardSend({
  wallet,
  confirmedSats,
  error,
  setError,
  calculatingMax,
  fresh,
  pendingOutgoing,
  retryablePayment,
  onBusyChange,
  onBroadcast,
  recipients,
  feeReady,
  getFee,
  draftKey,
  onSent,
  onTrack,
  children,
}: {
  wallet: OrchardWallet;
  confirmedSats: bigint | undefined;
  error?: string;
  setError: (message?: string) => void;
  calculatingMax: boolean;
  fresh: boolean;
  pendingOutgoing: boolean;
  retryablePayment?: OrchardPreparedPayment;
  onBusyChange: (busy: boolean) => void;
  onBroadcast: () => void;
  recipients: readonly { address: string; amount: string }[];
  feeReady: boolean;
  getFee: () => { rate: bigint; automatic: boolean };
  draftKey: string;
  onSent: (txid: string) => void;
  onTrack?: () => void;
  children: ReactNode;
}) {
  const { language, t } = useI18n();
  const [quote, setQuote] = useState<OrchardPaymentQuote>();
  const [prepared, setPrepared] = useState<OrchardPreparedPayment>();
  const [lastRetryablePayment, setLastRetryablePayment] = useState(retryablePayment);
  const [broadcastUncertain, setBroadcastUncertain] = useState(false);
  const [required, setRequired] = useState<{ review: OrchardConsolidationReview; key: string }>();
  const [busy, setBusy] = useState<'preview' | 'sign' | 'broadcast'>();
  const operationRef = useRef<AbortController | null>(null);
  const confirmationRef = useRef<HTMLElement | null>(null);
  const prepareButtonRef = useRef<HTMLButtonElement | null>(null);
  if (lastRetryablePayment !== retryablePayment) {
    setLastRetryablePayment(retryablePayment);
    if (retryablePayment) setPrepared(undefined);
  }
  const payment = retryablePayment ?? prepared;
  const review = payment ?? quote;
  const retrying = Boolean(retryablePayment || broadcastUncertain);
  useResetOnLanguageChange(() => setError(undefined));

  useEffect(() => () => {
    operationRef.current?.abort();
    wallet.clearPrepared();
    onBusyChange(false);
  }, [onBusyChange, wallet]);

  useEffect(() => {
    if (review) confirmationRef.current?.focus();
  }, [review]);

  function resetPayment() {
    wallet.clearPrepared();
    setPrepared(undefined);
    setQuote(undefined);
    setError(undefined);
    setBroadcastUncertain(false);
  }

  async function run(operation: 'preview' | 'sign' | 'broadcast') {
    if (operationRef.current || calculatingMax) return;
    if (operation !== 'broadcast' && (!fresh || pendingOutgoing || payment)) return;
    if (operation === 'preview' && (quote || !feeReady)) return;
    if (operation === 'sign' && !quote) return;
    if (operation === 'broadcast' && !payment) return;
    const controller = new AbortController();
    operationRef.current = controller;
    onBusyChange(true);
    setBusy(operation);
    setRequired(undefined);
    setError(undefined);
    try {
      if (operation === 'preview') {
        setBroadcastUncertain(false);
        const outputs = recipients.map(({ address, amount }) => ({
          address,
          amountSats: parseNitoAmountToSats(amount, { minimumSats: BigInt(1) }),
        }));
        const total = outputs.reduce((sum, output) => sum + output.amountSats, BigInt(0));
        if (confirmedSats === undefined || total >= confirmedSats) {
          setError(t('errors.send.insufficientFunds'));
          return;
        }
        const estimate = await wallet.preview(outputs, getFee(), controller.signal);
        if (!controller.signal.aborted) setQuote(estimate);
      } else if (operation === 'sign' && quote) {
        const signed = await wallet.sign(quote, controller.signal);
        if (!controller.signal.aborted) setPrepared(signed);
      } else if (payment) {
        const txid = await wallet.broadcast(payment, controller.signal);
        if (controller.signal.aborted) return;
        resetPayment();
        onSent(txid);
        onBroadcast();
      }
    } catch (caught: unknown) {
      if (!controller.signal.aborted) {
        if (caught instanceof OrchardConsolidationRequired) {
          setRequired({ review: caught.review, key: draftKey });
          return;
        }
        if (operation === 'sign') resetPayment();
        if (operation === 'broadcast') {
          if (caught instanceof OrchardWalletError && caught.code === 'ORCHARD_PREPARED_STALE') {
            resetPayment();
          } else {
            setBroadcastUncertain(true);
          }
          onBroadcast();
        }
        setError(translateWalletError(caught, t, operation === 'broadcast' ? 'network' : 'wallet'));
      }
    } finally {
      if (operationRef.current === controller) operationRef.current = null;
      if (!controller.signal.aborted) {
        setBusy(undefined);
        onBusyChange(false);
      }
    }
  }

  const directLimit = required?.review.directMaxSats;
  const formattedLimit = directLimit == null ? undefined : formatNitoAmount(directLimit, { language });
  return (
    <Card className="glass-panel border-amber-300/15 bg-transparent py-0">
      {children && (
        <CardHeader className="px-5 pt-5">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-xs font-bold uppercase tracking-[0.14em] text-amber-200">{t('nav.send')}</p>
              <CardTitle className="mt-2 text-lg text-white">{t('orchard.sendTitle')}</CardTitle>
            </div>
            {confirmedSats !== undefined ? (
              <div className="rounded-2xl border border-emerald-300/15 bg-emerald-300/[0.045] px-4 py-2.5">
                <p className="text-[10px] font-bold uppercase tracking-[0.12em] text-emerald-200">
                  {t('orchard.confirmedBalance')}
                </p>
                <p className="mt-1 font-mono text-sm font-bold text-emerald-100">
                  {formatNitoAmount(confirmedSats, { language })} NITO
                </p>
              </div>
            ) : null}
          </div>
        </CardHeader>
      )}
      <CardContent className="space-y-4 px-5 pb-5">
        {children && (
          <LocalizedForm
            className="space-y-3"
            onSubmit={(event) => {
              event.preventDefault();
              void run('preview');
            }}
          >
            <fieldset className="min-w-0 space-y-3" disabled={Boolean(busy || review || calculatingMax)} onChange={resetPayment}>
              {children}
            </fieldset>
            {review ? null : (
              <div className="flex">
                <Button
                  disabled={calculatingMax || !fresh || !feeReady || pendingOutgoing || Boolean(busy) || !confirmedSats}
                  ref={prepareButtonRef}
                  type="submit"
                >
                  {busy === 'preview' ? (
                    <LoaderCircle aria-hidden="true" className="animate-spin" data-icon="inline-start" />
                  ) : (
                    <ArrowUpRight aria-hidden="true" data-icon="inline-start" />
                  )}
                  {t('send.preview')}
                </Button>
              </div>
            )}
          </LocalizedForm>
        )}
        {children && !fresh && !payment ? (
          <output className="block text-sm text-slate-400">
            {t('orchard.syncNeeded')}
          </output>
        ) : null}
        {children && pendingOutgoing && !payment ? (
          <output className="block text-sm text-amber-100">
            {t('orchard.waitingOutgoing')}
          </output>
        ) : null}
        {review ? (
          <section aria-label={t(payment ? 'send.signedTitle' : 'send.preview')} ref={confirmationRef} tabIndex={-1} className="space-y-3 rounded-2xl border border-amber-300/20 bg-amber-300/5 p-4">
            {payment && <h3 aria-live="polite" className="font-bold text-amber-100">
              {t(retrying ? 'orchard.broadcastUnknown' : 'send.signedTitle')}
            </h3>}
            <dl className="grid gap-2 text-sm text-slate-200 sm:grid-cols-2">
              <div>
                <dt className="text-slate-400">{t('orchard.sendSource')}</dt>
                <dd className="font-semibold">{t('orchard.privateSource')}</dd>
              </div>
              {review.recipients.map((output, index) => (
                <div key={index} className="min-w-0 sm:col-span-2">
                  <dt className="text-slate-400">{t('send.recipient', { index: index + 1 })}</dt>
                  <dd className="flex flex-wrap justify-between gap-x-4 font-mono">
                    <span className="break-all">{output.address}</span>
                    <span>{formatNitoAmount(output.amountSats, { language })} NITO</span>
                  </dd>
                </div>
              ))}
              <div>
                <dt className="text-slate-400">{t('send.metricAmount')}</dt>
                <dd className="font-mono">{formatNitoAmount(review.amountSats, { language })} NITO</dd>
              </div>
              <div>
                <dt className="text-slate-400">{t('send.metricFee')}</dt>
                <dd className="font-mono">{`${formatNitoAmount(review.feeSats, { language })} NITO · ${review.feeRate.toString()} sats/vByte`}</dd>
              </div>
            </dl>
            <div className="flex flex-wrap gap-2">
              {!payment ? (
                <Button disabled={Boolean(busy) || !fresh || pendingOutgoing} type="button" onClick={() => void run('sign')}>
                  {busy === 'sign' ? (
                    <LoaderCircle aria-hidden="true" className="animate-spin" data-icon="inline-start" />
                  ) : (
                    <ShieldCheck aria-hidden="true" data-icon="inline-start" />
                  )}
                  {t('send.signAfterReview')}
                </Button>
              ) : (
                <Button disabled={Boolean(busy)} type="button" onClick={() => void run('broadcast')}>
                  {busy === 'broadcast' ? (
                    <LoaderCircle aria-hidden="true" className="animate-spin" data-icon="inline-start" />
                  ) : (
                    <ArrowUpRight aria-hidden="true" data-icon="inline-start" />
                  )}
                  {t(retrying ? 'orchard.retryBroadcast' : 'send.broadcastNow')}
                </Button>
              )}
              {!retrying ? (
                <Button
                  disabled={Boolean(busy)}
                  type="button"
                  variant="outline"
                  onClick={() => {
                    resetPayment();
                    requestAnimationFrame(() => prepareButtonRef.current?.focus());
                  }}
                >
                  {t(payment ? 'send.cancelBroadcast' : 'common.cancel')}
                </Button>
              ) : null}
            </div>
          </section>
        ) : null}
        {required && formattedLimit && required.key === draftKey && !pendingOutgoing ? (
          <div className="space-y-2 rounded-2xl border border-amber-300/25 p-3 text-sm">
            <output className="block">{t('noteMerge.required', { amount: formattedLimit })}</output>
            <Button type="button" variant="outline" disabled={!wallet.consolidation.dismissible()} onClick={() => {
              try { wallet.consolidation.show(required.review, draftKey); setRequired(undefined); }
              catch (caught) { setError(translateWalletError(caught, t, 'wallet')); }
            }}>{t('noteMerge.action')}</Button>
          </div>
        ) : null}
        {error ? (
          <p role="alert" className="rounded-xl border border-red-300/25 bg-red-300/5 p-3 text-sm text-red-100">
            {error}
          </p>
        ) : null}
        {onTrack && <Button type="button" variant="outline" onClick={onTrack}>{t('transaction.track')}</Button>}
      </CardContent>
    </Card>
  );
}
