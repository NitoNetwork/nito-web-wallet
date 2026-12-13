import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js';
import { CompactSizeLen } from '@scure/btc-signer/script.js';
import { ELECTRUM_MAX_TRANSACTION_HEX_CHARACTERS } from '../network/electrum';

// Nito's txid commits to transparent inputs, outputs, private effects and locktime.
// A Bitcoin nonWitnessUtxo cannot encode this parent. Retain its txid preimage
// so the signer can independently authenticate the referenced transparent output.
export function privateParentProof(raw: string, txid: string, vout: number, amount: bigint, script: string) {
  if (!/^000[2367]$/u.test(raw.slice(8, 12))) return undefined;
  if (raw.length > ELECTRUM_MAX_TRANSACTION_HEX_CHARACTERS) throw new Error('Oversized previous transaction');
  const bytes = hexToBytes(raw);
  let offset = 6;
  const take = (size: number) => {
    if (size > bytes.length - offset) throw new Error('Incomplete previous transaction');
    const field = bytes.subarray(offset, offset + size);
    offset += size;
    return field;
  };
  const count = () => {
    const prefix = bytes[offset];
    if (prefix === undefined) throw new Error('Missing CompactSize');
    return CompactSizeLen.decode(take(prefix < 253 ? 1 : prefix === 253 ? 3 : prefix === 254 ? 5 : 9));
  };
  const vector = () => take(count());
  const inputs = count();
  for (let i = 0; i < inputs; i++) {
    take(36);
    vector();
    take(4);
  }
  const outputs = count();
  if (!Number.isSafeInteger(vout) || vout < 0 || vout >= outputs) throw new Error('Missing previous output');
  for (let i = 0; i < outputs; i++) {
    const value = take(8);
    const lockingScript = vector();
    if (i === vout && (new DataView(value.buffer, value.byteOffset, 8).getBigUint64(0, true) !== amount ||
        bytesToHex(lockingScript) !== script.toLowerCase())) throw new Error('Previous output mismatch');
  }
  take(4 + 1 + 32 + 8);
  const actions = count();
  for (let i = 0; i < actions; i++) {
    take(1 + 4 * 32);
    vector();
    vector();
    vector();
  }
  const effectsEnd = offset;
  if (bytes[5]! & 1) {
    for (let i = 0; i < inputs; i++) {
      const items = count();
      for (let j = 0; j < items; j++) vector();
    }
  }
  if (bytes[5]! & 4) {
    if (count() !== actions) throw new Error('Mismatched private authorizations');
    for (let i = 0; i < actions; i++) vector();
    vector();
    vector();
  }
  const lockTime = take(4);
  const stripped = concatBytes(bytes.subarray(0, 4), Uint8Array.of(0, 2), bytes.subarray(6, effectsEnd), lockTime);
  if (offset !== bytes.length || bytesToHex(sha256(sha256(stripped)).reverse()) !== txid.toLowerCase()) {
    throw new Error('Previous transaction ID mismatch');
  }
  return bytesToHex(stripped);
}
