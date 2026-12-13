import type { Transaction } from '@scure/btc-signer';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import type { ShieldEnvelope } from '../crypto/workerProtocol';

export function shieldTransactionSize(actions: number, transparentVbytes: number) {
  // Core discounts private authorization and charges a minimum for proof verification.
  const effectsBytes = 46 + 826 * actions;
  const proofBytes = 2720 + 2272 * actions;
  const authBytes = 1 + 65 * actions + 3 + proofBytes + 65;
  return Math.max(transparentVbytes + 2 + effectsBytes + Math.ceil(authBytes / 4), 5000 + 1000 * actions);
}

export function assembleShieldTransaction(tx: Transaction, envelope: ShieldEnvelope) {
  const stripped = bytesToHex(tx.toBytes(true, false));
  const full = tx.hex;
  const version = stripped.slice(0, 8);
  const inputsAndOutputs = stripped.slice(8, -8);
  const locktime = stripped.slice(-8);
  const { effectsHex, authorizationHex } = envelope;
  const effects = hexToBytes(effectsHex);
  const shieldedSats = -new DataView(effects.buffer, effects.byteOffset, effects.byteLength).getBigInt64(37, true);
  const prefix = version + '00';
  const committed = inputsAndOutputs + effectsHex;
  const txid = bytesToHex(sha256(sha256(hexToBytes(prefix + '02' + committed + locktime))).reverse());
  const witnesses = tx.hasWitnesses ? full.slice(12 + inputsAndOutputs.length, -8) : '';
  const hex = prefix + (tx.hasWitnesses ? '07' : '06') + committed + witnesses + authorizationHex + locktime;
  const strippedBytes = (prefix.length + 2 + committed.length + locktime.length) / 2;
  return { hex, txid, shieldedSats, weight: 3 * strippedBytes + hex.length / 2 };
}
