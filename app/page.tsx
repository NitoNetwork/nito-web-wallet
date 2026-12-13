'use client';

import Image from 'next/image';
import { ArrowRightLeft, ExternalLink } from 'lucide-react';
import { useCallback, useState, type CSSProperties } from 'react';

import { WalletLanguageSelect } from '@/components/wallet-language-select';
import packageManifest from '@/package.json';
import { LanguageProvider, useI18n } from '@/src/i18n';
import type { NitoNetwork } from '@/src/network/nitoNetworks';
import { WalletAccessWorkspace } from './wallet-access-workspace';
import { WALLET_NETWORK_LOGOS } from './wallet-network-brand';

const WALLET_VERSION = packageManifest.version;
const WALLET_VERSION_LABEL = `v${WALLET_VERSION}`;
const WALLET_RELEASE_URL = `https://github.com/NitoNetwork/nito-web-wallet/releases/tag/v${WALLET_VERSION}`;

function NitoBrand({ chain }: { chain: NitoNetwork }) {
  return (
    <div className="group/brand flex min-w-0 items-center gap-3 sm:gap-4">
      <Image
        alt="Nito"
        className="aurora-brand-logo size-11 shrink-0 object-contain transition-transform duration-500 group-hover/brand:-translate-y-0.5 group-hover/brand:scale-105 motion-reduce:transition-none sm:size-15"
        height={60}
        src={WALLET_NETWORK_LOGOS[chain]}
        width={60}
      />
      <div className="min-w-0 max-[399px]:sr-only sm:flex sm:items-baseline sm:gap-3">
        <p className="truncate text-[15px] font-black leading-none tracking-[0.2em] text-white sm:text-xl">
          NITO
        </p>
        <p className="mt-1.5 hidden text-[10px] font-semibold uppercase tracking-[0.18em] text-slate-400 min-[390px]:block sm:mt-0 sm:text-sm">
          Web Wallet
        </p>
      </div>
    </div>
  );
}

function WalletNetworkSwitch({
  chain,
  disabled,
  onChange,
}: {
  chain: NitoNetwork;
  disabled: boolean;
  onChange: (chain: NitoNetwork) => void;
}) {
  const { t } = useI18n();
  const target = chain === 'mainnet' ? 'testnet' : 'mainnet';
  const labels = { mainnet: t('settings.mainnet'), testnet: t('settings.testnet') };

  return (
    <fieldset
      className="flex min-w-0 shrink-0 items-center gap-1 rounded-full border border-sky-200/15 bg-[#081321] pl-1.5 text-[11px] font-bold sm:gap-2 sm:pl-2 sm:text-xs"
      id="wallet-network-switch"
    >
      <legend className="sr-only">{t('settings.network')}</legend>
      <span
        aria-current="true"
        className={`rounded-full px-1.5 py-1 sm:px-2 ${chain === 'testnet' ? 'bg-emerald-300/10 text-emerald-200' : 'bg-sky-300/10 text-sky-200'}`}
      >
        {labels[chain]}
      </span>
      <ArrowRightLeft aria-hidden="true" className="size-3 shrink-0 text-slate-400" />
      <button
        className="min-h-11 rounded-full px-2 text-slate-200 hover:bg-white/8 hover:text-white focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-sky-300 disabled:opacity-50 sm:px-3"
        disabled={disabled}
        onClick={() => onChange(target)}
        type="button"
      >
        {labels[target]}
      </button>
    </fieldset>
  );
}

function WalletPage() {
  const { t } = useI18n();
  const [chain, setChain] = useState<NitoNetwork>('mainnet');
  const [networkSwitchBusy, setNetworkSwitchBusy] = useState(false);
  const resetSessionNetwork = useCallback(() => {
    setChain('mainnet');
    setNetworkSwitchBusy(false);
  }, []);
  const walletCanvasStyle = {
    '--wallet-background-wide':
      'url("/nito-wallet-horizon-wide.png")',
    '--wallet-background-portrait': 'url("/nito-wallet-horizon.png")',
  } as CSSProperties;

  return (
    <main
      className="wallet-canvas flex min-h-dvh flex-col text-foreground"
      style={walletCanvasStyle}
    >
      <header className="aurora-header top-0 z-50 border-b">
        <div className="mx-auto flex h-20 max-w-[1500px] items-center justify-between gap-2 px-4 sm:h-22 sm:gap-3 sm:px-6 lg:px-8">
          <NitoBrand chain={chain} />
          <div className="flex items-center gap-1.5 sm:gap-2">
            <WalletLanguageSelect id="header-wallet-language" />
            <div
              className="flex items-center gap-2 rounded-full border border-emerald-300/10 bg-emerald-300/[0.045] px-2 py-1.5 text-[11px] font-bold text-emerald-100/80 sm:px-3"
              title={t('app.ready')}
            >
              <span className="size-2 rounded-full bg-emerald-400" />
              <span className="hidden sm:inline">{t('app.ready')}</span>
            </div>
            <WalletNetworkSwitch
              chain={chain}
              disabled={networkSwitchBusy}
              onChange={setChain}
            />
          </div>
        </div>
      </header>

      <WalletAccessWorkspace
        chain={chain}
        onNetworkSwitchBusyChange={setNetworkSwitchBusy}
        onSessionReset={resetSessionNetwork}
      />

      <footer className="aurora-footer mt-auto border-t px-4 py-6 sm:px-6">
        <div className="mx-auto flex max-w-[1500px] flex-wrap items-center justify-center gap-x-2">
          <a
            className="inline-flex min-h-11 items-center justify-center gap-2 rounded-full px-4 text-center text-sm font-semibold text-slate-400 transition-colors hover:text-sky-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/70 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            href="https://github.com/NitoNetwork/nito-web-wallet"
            rel="noopener noreferrer"
            target="_blank"
          >
            <span>{t('footer.officialRepository')}</span>
            <ExternalLink aria-hidden="true" className="size-4 shrink-0" />
          </a>
          <span aria-hidden="true" className="text-slate-700">
            {'·'}
          </span>
          <a
            aria-label={WALLET_VERSION_LABEL}
            className="inline-flex min-h-11 items-center justify-center rounded-full px-3 text-sm font-semibold text-slate-500 transition-colors hover:text-sky-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-300/70 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
            href={WALLET_RELEASE_URL}
            rel="noopener noreferrer"
            target="_blank"
          >
            {WALLET_VERSION_LABEL}
          </a>
        </div>
      </footer>
    </main>
  );
}

export default function Home() {
  return (
    <LanguageProvider>
      <WalletPage />
    </LanguageProvider>
  );
}
