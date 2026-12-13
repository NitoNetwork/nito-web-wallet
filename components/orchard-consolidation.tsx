'use client';

import { useEffect, useRef, useState } from 'react';
import { Button } from './ui/button';
import { Card, CardContent } from './ui/card';
import { useI18n } from '@/src/i18n';
import { translateWalletError } from '@/src/i18nError';
import { nitoTransactionExplorerUrl } from '@/src/network/explorer';
import type { NitoNetwork } from '@/src/network/nitoNetworks';
import { formatNitoAmount } from '@/src/ui/formatNito';
import { orchardPreparation } from '@/src/ui/orchardPreparation';
import type { OrchardWave } from '@/src/wallet/orchardConsolidation';
import type { OrchardWallet } from '@/src/wallet/orchardWallet';

type Props = {
  wallet: OrchardWallet;
  wave?: OrchardWave;
  chain: NitoNetwork;
  count: number;
  fresh: boolean;
  draftKey: string;
  getFee: () => { rate: bigint; automatic: boolean };
  onSync: () => void;
};

const statusKey = {
  checkingNotes: 'noteMerge.checkingNotes', verifying: 'noteMerge.verifying',
  ready: 'noteMerge.ready', proving: 'noteMerge.proving', signed: 'noteMerge.signed', broadcasting: 'noteMerge.broadcasting', unknown: 'orchard.broadcastUnknown',
  sent: 'transaction.broadcasted', mempool: 'noteMerge.mempool', confirmed: 'transaction.confirmed',
  conflict: 'noteMerge.conflict', dropped: 'orchard.broadcastUnknown',
} as const;

function BatchProgress({ label, completed, total, active = false }: { label: string; completed: number; total: number; active?: boolean }) {
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-3 text-sm">
        <span className="font-semibold">{label}</span>
        <span className="font-mono tabular-nums">{`${completed}/${total}`}</span>
      </div>
      <div className="relative overflow-hidden rounded-full">
        <progress aria-label={label} value={completed} max={total} className="wallet-scan-progress block h-2 w-full appearance-none rounded-full" />
        {active && completed < total && <span aria-hidden="true" className="orchard-progress-active absolute inset-y-0"
          style={{ left: `${100 * completed / total}%`, width: `${100 / total}%` }} />}
      </div>
    </div>
  );
}

export function OrchardConsolidationPanel({ wallet, wave, chain, count, fresh, draftKey, getFee, onSync }: Props) {
  const { t, language } = useI18n();
  const [error, setError] = useState<unknown>();
  const [quoting, setQuoting] = useState(false);
  const title = useRef<HTMLHeadingElement>(null);
  const review = wave?.review;
  const confirmTitle = useRef<HTMLHeadingElement>(null);
  const total = wave?.batches.length ?? 0;
  const signed = wave?.batches.filter(b => b.status === 'signed' || b.txid).length ?? 0;
  const submitted = wave?.batches.some(b => b.txid) ?? false;
  const started = Boolean(wave?.running || signed);
  const awaitingConfirmation = total > 0 && signed === total && !submitted && !wave?.running;
  useEffect(() => { if (awaitingConfirmation) confirmTitle.current?.focus(); }, [awaitingConfirmation]);
  useEffect(() => { if (review) title.current?.focus(); }, [review]);
  useEffect(() => {
    if (!started && wave?.draftKey && wave.draftKey !== draftKey) wallet.consolidation.dismiss();
  }, [wave, draftKey, started, wallet]);
  const money = (sats: string | bigint) => formatNitoAmount(BigInt(sats), { language }) + ' NITO';
  async function act(action: 'quote' | 'prepare' | 'broadcast') {
    setError(undefined);
    try {
      if (action === 'quote') {
        setQuoting(true);
        wallet.consolidation.show(await wallet.quoteConsolidation(getFee()));
      } else if (review) {
        if (action === 'prepare') await wallet.consolidation.prepare(review);
        else await wallet.consolidation.broadcast(review);
        onSync();
      }
    } catch (caught) {
      setError(caught);
      onSync();
    } finally { setQuoting(false); }
  }
  function dismiss() {
    setError(undefined);
    wallet.consolidation.dismiss();
    onSync();
  }
  const preparation = orchardPreparation(wave?.batches ?? []);
  const percent = new Intl.NumberFormat(language, { style: 'percent' });
  const confirmed = wave?.batches.filter(b => b.status === 'confirmed').length ?? 0;
  const minedBlocks = new Set(wave?.batches.filter(b => b.height !== undefined).map(b => b.height)).size;
  const pooled = wave?.batches.filter(b => b.status === 'mempool').length ?? 0;
  const sent = (wave?.batches.filter(b => b.status === 'sent').length ?? 0) + pooled + confirmed;
  const blocks = review ? Math.max(
    Math.ceil(review.batches.reduce((n, b) => n + b.weight, 0) / 800000),
    Math.ceil(review.batches.filter(b => b.weight > 800000 / 3).length / 2),
  ) : 0;
  const retryBroadcast = submitted && wave?.batches.some(b => b.status === 'signed' || b.status === 'unknown' || b.status === 'dropped');

  const sending = wave?.running === 'broadcasting';
  const blocked = !fresh || quoting || Boolean(wave?.running);
  return (
    <Card className="glass-panel py-0">
      <CardContent className="space-y-3 p-5 sm:p-6">
        <h2 tabIndex={-1} ref={title} className="font-semibold text-white">{t('noteMerge.title')}</h2>
        {review && wave ? (
          <>
            <p className="text-sm">{t('noteMerge.summary', { before: review.before, after: review.after, count: total })}</p>
            <p className="text-sm">{t('consolidation.metricFees')}{' · '}<strong>{money(review.totalFeeSats)}</strong>{` · ${review.rate} nitoshi/vB`}</p>
            {review.directMaxSats !== null ? <p className="text-sm">{t('noteMerge.paymentFees', { amount: money(review.paymentFeeSats) })}</p> : null}
            {review.laterFeeSats !== '0' ? <p className="text-sm">{t('noteMerge.laterFees', { later: money(review.laterFeeSats) })}</p> : null}
            {total > 1 ? <p className="text-sm text-slate-300">{t('noteMerge.blocks', { count: blocks })}</p> : null}
            {!submitted && !awaitingConfirmation && !sending && <p className="text-sm text-slate-300">{t('noteMerge.prepareHint')}</p>}
            {started && !submitted && !sending && (
              <div className="space-y-2 rounded-2xl border border-sky-300/15 bg-sky-400/5 p-4">
                <div className="flex items-center justify-between gap-3 text-sm font-semibold">
                  <span>{t('noteMerge.preparation')}</span>
                  <span className="font-mono tabular-nums">{percent.format(preparation.percent / 100)}</span>
                </div>
                <progress aria-label={t('noteMerge.preparation')} value={preparation.percent} max={100}
                  className="wallet-scan-progress block h-2 w-full appearance-none rounded-full" />
                <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-sm text-slate-300">
                  <output>{t('noteMerge.prepared')} <span className="font-mono tabular-nums text-white">{`${signed}/${total}`}</span></output>
                  {wave.running === 'preparing' && signed < total && (
                    <span>{preparation.active.length
                      ? t('noteMerge.active', { indices: new Intl.ListFormat(language).format(preparation.active.map(String)) })
                      : t('noteMerge.startingProver')}</span>
                  )}
                </div>
              </div>
            )}
            {(submitted || sending) && (
              <div className="space-y-3 rounded-2xl border border-sky-300/15 bg-sky-400/5 p-4 text-sm">
                <BatchProgress label={t('noteMerge.broadcasting')} completed={sent} total={total} active={sending} />
                {sent > 0 && <BatchProgress label={t('transaction.confirmed')} completed={confirmed} total={total} />}
                <output className="block text-slate-300">{t('noteMerge.progress', { pooled, blocks: minedBlocks })}</output>
                {(sending || sent === total && confirmed < total) && <p>{t(sent === total ? 'noteMerge.closeHint' : 'noteMerge.sendingHint')}</p>}
              </div>
            )}
            <details className="text-sm">
              <summary className="cursor-pointer">{`${t('consolidation.metricTransactions')} (${total})`}</summary>
              <ol className="mt-2 max-h-72 space-y-2 overflow-auto">
                {review.batches.map((batch, index) => {
                  const b = wave.batches[index];
                  return <li key={batch.positions[0]} className="rounded-xl border border-white/10 p-2">
                    <p>{t('noteMerge.batch', { index: index + 1, count: batch.positions.length, amount: money(batch.amountSats), fee: money(batch.feeSats) })}</p>
                    {b.status === 'proving' && b.proofPercent !== undefined ? (
                      <div className="mt-1 space-y-1">
                        <div className="flex items-center justify-between gap-3">
                          <span>{t('noteMerge.proofEncoded')}</span>
                          <span className="font-mono tabular-nums">{percent.format(b.proofPercent / 100)}</span>
                        </div>
                        <progress aria-label={t('noteMerge.proofEncoded') + ` · ${index + 1}/${total}`} value={b.proofPercent} max={100}
                          className="wallet-scan-progress block h-2 w-full appearance-none rounded-full" />
                      </div>
                    ) : <span>{t(statusKey[b.status])}</span>}
                    {b.txid ? <a className="ml-2 break-all text-sky-300 underline" href={nitoTransactionExplorerUrl(b.txid, chain)} target="_blank" rel="noopener noreferrer">{b.txid}</a> : null}
                  </li>;
                })}
              </ol>
            </details>
          </>
        ) : <p className="text-sm text-slate-300">{t('noteMerge.offer', { count })}</p>}
        <div className="flex flex-wrap gap-2">
          {!review && <Button type="button" disabled={blocked} onClick={() => void act('quote')}>{t('noteMerge.action')}</Button>}
          {review && !wave?.running && signed < total && !submitted && (
            <Button type="button" disabled={blocked} onClick={() => void act('prepare')}>{t('noteMerge.prepare')}</Button>
          )}
          {awaitingConfirmation && review && (
            <section aria-labelledby="note-merge-confirm-title" className="w-full space-y-3 rounded-2xl border border-amber-300/25 bg-amber-300/5 p-4">
              <h3 id="note-merge-confirm-title" ref={confirmTitle} tabIndex={-1} className="font-semibold text-amber-100">{t('noteMerge.confirmTitle')}</h3>
              <p className="text-sm text-slate-200">{t('noteMerge.confirmDetails', { fee: money(review.totalFeeSats) })}</p>
              <div className="flex flex-wrap gap-2">
                <Button type="button" disabled={blocked} onClick={() => void act('broadcast')}>{t('noteMerge.broadcast')}</Button>
                <Button type="button" variant="outline" onClick={dismiss}>{t('send.cancelBroadcast')}</Button>
              </div>
            </section>
          )}
          {retryBroadcast && !wave?.running && <Button type="button" disabled={blocked} onClick={() => void act('broadcast')}>{t('orchard.retryBroadcast')}</Button>}
          {review && !awaitingConfirmation && wallet.consolidation.dismissible() && (
            <Button type="button" variant="outline" onClick={dismiss}>{t(submitted ? 'common.close' : 'common.cancel')}</Button>
          )}
        </div>
        {error ? <p role="alert" className="text-sm text-red-200">{translateWalletError(error, t, 'wallet')}</p> : null}
      </CardContent>
    </Card>
  );
}
