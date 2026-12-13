export const NITO_NETWORKS = {
  mainnet: {
    orchardActivationHeight: 1_165_432,
    genesisHash: '00000000103d1acbedc9bb8ff2af8cb98a751965e784b4e1f978f3d5544c6c3c',
    address: {
      bech32: 'nito',
      pubKeyHash: 0,
      scriptHash: 5,
      wif: 128,
      bip32: { public: 0x0488b21e, private: 0x0488ade4 },
    },
  },
  testnet: {
    orchardActivationHeight: 0,
    genesisHash: '00000000ddbcc1487e98d0e27fcc235129c543e6b6066df0cc0d157a0e02312b',
    address: {
      bech32: 'tn',
      pubKeyHash: 111,
      scriptHash: 196,
      wif: 239,
      bip32: { public: 0x043587cf, private: 0x04358394 },
    },
  },
} as const;

export type NitoNetwork = keyof typeof NITO_NETWORKS;

/** Core may include Orchard in H; the Mainnet wallet opens when H+1 is on the active chain. */
export function orchardWalletActive(network: NitoNetwork, height: number | undefined) {
  return height !== undefined && Number.isSafeInteger(height) &&
    height >= NITO_NETWORKS[network].orchardActivationHeight + (network === 'mainnet' ? 1 : 0);
}
