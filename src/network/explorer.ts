import type { NitoNetwork } from './nitoNetworks';

const EXPLORER = {
  mainnet: 'https://mempool-explorer.nito.network',
  testnet: 'https://testnet-explorer.nito.network',
} satisfies Record<NitoNetwork, string>;

export const nitoTransactionExplorerUrl = (txid: string, network: NitoNetwork = 'mainnet'): string => {
  const normalized = txid.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/u.test(normalized)) {
    throw new Error(
      'A valid transaction id is required for the explorer link.',
    );
  }
  return `${EXPLORER[network]}/tx/${normalized}`;
};
