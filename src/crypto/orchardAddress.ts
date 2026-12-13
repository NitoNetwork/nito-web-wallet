import { bech32m } from 'bech32';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';

import { NITO_NETWORKS, type NitoNetwork } from '../network/nitoNetworks';

export function isOrchardRecipient(address: string, network: NitoNetwork = 'mainnet') {
  return address.trim().toLowerCase().startsWith(NITO_NETWORKS[network].address.bech32 + '1x');
}

/** Nito Core's version-2 Orchard receiver encoding. */
export function encodeOrchardAddress(rawAddressHex: string, network: NitoNetwork): string {
  if (!/^[a-f0-9]{86}$/u.test(rawAddressHex)) {
    throw new Error('Invalid Orchard receiver bytes.');
  }
  const payload = Uint8Array.of(2, 1, ...hexToBytes(rawAddressHex));
  return bech32m.encode(NITO_NETWORKS[network].address.bech32, [6, ...bech32m.toWords(payload)]);
}

export function decodeOrchardAddress(address: string, network: NitoNetwork): string {
  const decoded = bech32m.decode(address);
  if (decoded.prefix !== NITO_NETWORKS[network].address.bech32 || decoded.words[0] !== 6) {
    throw new Error('The recipient is not an Orchard address for this network.');
  }
  const payload = bech32m.fromWords(decoded.words.slice(1));
  if (payload.length !== 45 || payload[0] !== 2 || payload[1] !== 1) {
    throw new Error('Invalid Orchard receiver payload.');
  }
  return bytesToHex(Uint8Array.from(payload.slice(2)));
}
