import Image from 'next/image';
import type { ReactNode } from 'react';

import type { NitoNetwork } from '@/src/network/nitoNetworks';
import { WALLET_NETWORK_LOGOS } from './wallet-network-brand';

export function WalletSyncFrame({
  chain,
  title,
  failed = false,
  children,
}: {
  chain: NitoNetwork;
  title: string;
  failed?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="flex min-h-[calc(100dvh-8rem)] items-center justify-center py-10">
      <div className="w-full max-w-md text-center">
        <Image
          alt="NITO"
          className={`aurora-brand-logo mx-auto size-24 ${failed ? 'opacity-70 grayscale-[0.2]' : 'aurora-scan-logo'}`}
          height={96}
          src={WALLET_NETWORK_LOGOS[chain]}
          width={96}
        />
        <h2 className="mt-6 text-xl font-bold tracking-tight text-white">{title}</h2>
        {children}
      </div>
    </div>
  );
}
