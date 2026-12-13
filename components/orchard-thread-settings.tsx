'use client';

import { useOrchardThreadSettings } from '@/src/crypto/orchardThreadSettings';
import { useI18n } from '@/src/i18n';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';

export function OrchardThreadSettings() {
  const { t } = useI18n();
  const { limit, setLimit, maximum, automatic, busy, effective } =
    useOrchardThreadSettings();
  const singleThread = maximum === 1;
  const reduced = effective !== undefined && effective < (limit || automatic);

  return (
    <Card className="glass-panel border-white/[0.08] bg-transparent py-0">
      <CardHeader className="px-5 pt-5">
        <CardTitle className="text-base text-white">
          {t('settings.orchardProofs')}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-2 px-5 pb-5">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
          <label className="text-slate-300" htmlFor="orchard-proof-threads">
            {t('settings.threadLimit')}
          </label>
          <select
            id="orchard-proof-threads"
            aria-describedby="orchard-threads-hint orchard-threads-status"
            className="min-h-11 w-full rounded-xl border border-white/10 bg-[#050d1a] px-3 text-base font-semibold text-slate-100 outline-none transition hover:border-sky-200/20 focus:border-sky-300/50 focus:ring-4 focus:ring-sky-300/10 disabled:cursor-not-allowed disabled:opacity-70 sm:w-auto sm:text-sm"
            value={limit}
            disabled={busy || singleThread}
            onChange={(event) => setLimit(Number(event.currentTarget.value))}
          >
            <option value={0}>
              {t('settings.threadAuto', { count: automatic })}
            </option>
            {Array.from({ length: maximum }, (_, index) => (
              <option key={index + 1} value={index + 1}>
                {index + 1}
              </option>
            ))}
          </select>
        </div>
        <p
          id="orchard-threads-hint"
          className="text-xs leading-5 text-slate-400"
        >
          {singleThread ? t('settings.threadSingle') : t('settings.threadHint')}
        </p>
        <output
          id="orchard-threads-status"
          htmlFor="orchard-proof-threads"
          className="block text-xs leading-5 text-sky-200 empty:hidden"
        >
          {busy
            ? t('settings.threadBusy')
            : reduced && t('settings.threadReduced', { count: effective })}
        </output>
      </CardContent>
    </Card>
  );
}
