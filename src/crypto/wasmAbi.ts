import { hexToBytes } from '@noble/hashes/utils.js';
import type { OrchardBatch, OrchardBatchResult } from '../network/orchardCompact';

export const SCAN_RECORD_BYTES = 148;
export const SCAN_MATCH_BYTES = 49;
const SCAN_KEY_BYTES = 192;
const MAX_WASM_STRING_BYTES = 16 * 1024 * 1024;
const WEB_CRYPTO_RANDOM_CHUNK_BYTES = 65_536;

type WasmCryptoExports = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  nito_wallet_crypto_alloc(length: number): number;
  nito_wallet_crypto_free(pointer: number): void;
  nito_wallet_crypto_free_bytes(pointer: number, length: number): void;
  nito_wallet_crypto_invoke(operation: number, request: number): number;
  nito_orchard_lane?(op: number, start: number, pointer: number, length: number): number;
  nito_orchard_scan?(pointer: number, length: number): number;
  nito_cache_material?(single: number, pointer: number, length: number): number;
  nito_orchard_checkpoint?(operation: number, pointer: number, length: number): number;
};

type CryptoEnvelope<T> =
  | { ok: true; result: T }
  | { ok: false; error: { code: string; message: string } };

export type WasmEntropySource = (bytes: Uint8Array) => void;

export class NitoCryptoError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'NitoCryptoError';
  }
}

export function isWasmCryptoExports(value: WebAssembly.Exports): value is WasmCryptoExports {
  const candidate = value as Partial<WasmCryptoExports>;
  return (
    candidate.memory instanceof WebAssembly.Memory &&
    typeof candidate.nito_wallet_crypto_alloc === 'function' &&
    typeof candidate.nito_wallet_crypto_free === 'function' &&
    typeof candidate.nito_wallet_crypto_free_bytes === 'function' &&
    typeof candidate.nito_wallet_crypto_invoke === 'function'
  );
}

function fillWithWebCrypto(bytes: Uint8Array): void {
  for (let offset = 0; offset < bytes.length; offset += WEB_CRYPTO_RANDOM_CHUNK_BYTES) {
    crypto.getRandomValues(
      bytes.subarray(offset, Math.min(offset + WEB_CRYPTO_RANDOM_CHUNK_BYTES, bytes.length)),
    );
  }
}

function readNullTerminatedUtf8(memory: WebAssembly.Memory, pointer: number): string {
  if (!Number.isSafeInteger(pointer) || pointer <= 0) {
    throw new NitoCryptoError('INVALID_WASM_RESPONSE', 'The WASM core returned an invalid pointer.');
  }
  const bytes = new Uint8Array(memory.buffer);
  const upperBound = Math.min(bytes.length, pointer + MAX_WASM_STRING_BYTES);
  let end = pointer;
  while (end < upperBound && bytes[end] !== 0) end += 1;
  if (end === upperBound) {
    throw new NitoCryptoError(
      'INVALID_WASM_RESPONSE',
      'The WASM core returned an unterminated or oversized response.',
    );
  }
  const decoder = new TextDecoder('utf-8', { fatal: true });
  if (memory.buffer instanceof ArrayBuffer) return decoder.decode(bytes.subarray(pointer, end));
  const copy = bytes.slice(pointer, end);
  try {
    return decoder.decode(copy);
  } finally {
    copy.fill(0);
  }
}

export class NitoWasmCrypto {
  private disposed = false;
  private progress?: (percent: number) => void;
  reportProofProgress(percent: number): void { this.progress?.(percent); }
  constructor(private readonly exports: WasmCryptoExports) {}

  dispose(): void {
    this.disposed = true;
    new Uint8Array(this.exports.memory.buffer).fill(0);
  }

  // Fixed-size binary inputs are scoped to this synchronous call. The WASM
  // allocator and the calculation may both grow memory, invalidating views.
  private withBuffer<T>(size: number, run: (pointer: number, buffer: Uint8Array) => T): T {
    if (this.disposed) throw new NitoCryptoError('SESSION_LOCKED', 'The cryptographic session ended.');
    const pointer = this.exports.nito_wallet_crypto_alloc(size);
    if (!pointer) throw new NitoCryptoError('WASM_ALLOCATION_FAILED', 'Cannot allocate reader data.');
    try {
      return run(pointer, new Uint8Array(this.exports.memory.buffer, pointer, size));
    } finally {
      new Uint8Array(this.exports.memory.buffer, pointer, size).fill(0);
      this.exports.nito_wallet_crypto_free_bytes(pointer, size);
    }
  }

  // Only called inside the session worker. Never return KDF inputs through
  // the JSON wallet protocol, which is also used by the application thread.
  cacheMaterial(secret: string | { mnemonic: string; bip39Passphrase: string }) {
    const single = typeof secret === 'string';
    const bytes = new TextEncoder().encode(single ? secret : JSON.stringify(secret));
    try {
      return this.withBuffer(bytes.length, (pointer, buffer) => {
        buffer.set(bytes);
        if (this.exports.nito_cache_material?.(Number(single), pointer, bytes.length) !== 1)
          throw new Error('Invalid sync material.');
        return new Uint8Array(this.exports.memory.buffer, pointer, 32).slice();
      });
    } finally { bytes.fill(0); }
  }

  private checkpoint(op: number, size: number, input?: Uint8Array) {
    return this.withBuffer(size, (pointer, buffer) => {
      if (input) buffer.set(input);
      const length = this.exports.nito_orchard_checkpoint?.(op, pointer, size);
      if (length === undefined || length < 0 || length > size) throw new Error('Invalid reader checkpoint.');
      return new Uint8Array(this.exports.memory.buffer, pointer, length).slice();
    });
  }

  saveFrontier() {
    for (let size = 65_536; size <= MAX_WASM_STRING_BYTES; size *= 2) {
      const saved = this.checkpoint(0, size);
      if (saved.length) return saved;
    }
    throw new Error('Reader checkpoint exceeds local limits.');
  }

  restoreFrontier(data: Uint8Array) {
    if (this.checkpoint(1, data.length, data).length !== 1) throw new Error('Invalid reader frontier.');
  }

  takeChangedPages() { return this.checkpoint(2, 256 * 1024); }

  installPage(page: Uint8Array) {
    if (this.checkpoint(3, page.length, page).length !== 1) throw new Error('Invalid reader page.');
  }

  missingPages(actions: Uint8Array, matches: Uint8Array) {
    const count = actions.length / SCAN_RECORD_BYTES;
    if (!Number.isInteger(count) || count > 512 || matches.length !== count * SCAN_MATCH_BYTES)
      throw new Error('Invalid reader inputs.');
    const keys = new Uint8Array(count * 64);
    try {
      let n = 0;
      for (let i = 0; i < count; i++) {
        const a = i * SCAN_RECORD_BYTES, m = i * SCAN_MATCH_BYTES;
        keys.set(actions.subarray(a, a + 32), n);
        n += 32;
        if (matches[m + 4]) {
          keys.set(matches.subarray(m + 13, m + 45), n);
          n += 32;
        }
      }
      return n ? this.checkpoint(4, n, keys.subarray(0, n)) : new Uint8Array();
    } finally { keys.fill(0); }
  }

  private runLane(op: number, start: number, pointer: number, size: number) {
    if (this.exports.nito_orchard_lane?.(op, start, pointer, size) !== 1)
      throw new NitoCryptoError('INVALID_ORCHARD_BATCH', 'Invalid local Orchard reader input.');
  }

  // Local worker bootstrap only. No user-facing command can request these bytes.
  readerContext(): Uint8Array<ArrayBuffer> {
    return this.withBuffer(SCAN_KEY_BYTES, pointer => {
      this.runLane(0, 0, pointer, SCAN_KEY_BYTES);
      return new Uint8Array(this.exports.memory.buffer, pointer, SCAN_KEY_BYTES).slice();
    });
  }

  initializeLane(context: Uint8Array) {
    if (context.length !== SCAN_KEY_BYTES) throw new Error('Invalid reader context.');
    this.withBuffer(context.length, (pointer, buffer) => {
      buffer.set(context);
      this.runLane(1, 0, pointer, buffer.length);
    });
  }

  trialDecrypt(start: number, actions: Uint8Array): Uint8Array<ArrayBuffer> {
    const count = actions.length / SCAN_RECORD_BYTES;
    if (!Number.isInteger(count) || count < 1 || count > 512 || !Number.isSafeInteger(start) ||
        start < 0 || start + count > 2 ** 32) throw new Error('Invalid reader range.');
    return this.withBuffer(actions.length, (pointer, buffer) => {
      buffer.set(actions);
      this.runLane(2, start, pointer, buffer.length);
      return new Uint8Array(this.exports.memory.buffer, pointer, count * SCAN_MATCH_BYTES).slice();
    });
  }

  scanBatch({ start, reset, actions, expectedRoot, summarize }: OrchardBatch, matches?: Uint8Array): OrchardBatchResult {
    const count = actions.length / SCAN_RECORD_BYTES;
    if (!Number.isSafeInteger(start) || start < 0 || start + count > 2 ** 32 || !Number.isInteger(count) ||
        count > 512 || (matches && matches.length !== count * SCAN_MATCH_BYTES) ||
        (expectedRoot !== undefined && expectedRoot.length !== 64)) throw new Error('Invalid scan batch.');
    const offset = expectedRoot === undefined ? 9 : 41;
    const size = offset + actions.length + (matches?.length ?? 0);
    return this.withBuffer(size, (pointer, buffer) => {
      buffer[0] = (reset ? 1 : 0) | (expectedRoot !== undefined ? 2 : 0) | (summarize ? 4 : 0) | (matches ? 8 : 0);
      new DataView(buffer.buffer, pointer, size).setBigUint64(1, BigInt(start), true);
      if (expectedRoot !== undefined) buffer.set(hexToBytes(expectedRoot), 9);
      buffer.set(actions, offset);
      if (matches) buffer.set(matches, offset + actions.length);
      const result = this.exports.nito_orchard_scan?.(pointer, size);
      if (!result) throw new NitoCryptoError('INVALID_WASM_RESPONSE', 'Invalid Orchard reader response.');
      try {
        const envelope: CryptoEnvelope<OrchardBatchResult> = JSON.parse(readNullTerminatedUtf8(this.exports.memory, result));
        if (!envelope.ok) throw new NitoCryptoError(envelope.error.code, envelope.error.message);
        return envelope.result;
      } finally {
        this.exports.nito_wallet_crypto_free(result);
      }
    });
  }

  invoke<T>(operation: string, request: unknown, onProgress?: (percent: number) => void): T {
    if (this.disposed) throw new NitoCryptoError('SESSION_LOCKED', 'The cryptographic session ended.');
    if (!/^[A-Za-z][A-Za-z0-9]{0,63}$/u.test(operation)) {
      throw new NitoCryptoError('INVALID_OPERATION', 'Invalid cryptographic operation name.');
    }

    const encoder = new TextEncoder();
    const operationBytes = encoder.encode(`${operation}\0`);
    const requestBytes = encoder.encode(`${JSON.stringify(request)}\0`);
    if (requestBytes.length > MAX_WASM_STRING_BYTES) {
      requestBytes.fill(0);
      throw new NitoCryptoError('REQUEST_TOO_LARGE', 'Cryptographic request exceeds size policy.');
    }

    const operationPointer = this.exports.nito_wallet_crypto_alloc(operationBytes.length);
    const requestPointer = this.exports.nito_wallet_crypto_alloc(requestBytes.length);
    if (!operationPointer || !requestPointer) {
      if (operationPointer) {
        this.exports.nito_wallet_crypto_free_bytes(operationPointer, operationBytes.length);
      }
      if (requestPointer) {
        this.exports.nito_wallet_crypto_free_bytes(requestPointer, requestBytes.length);
      }
      operationBytes.fill(0);
      requestBytes.fill(0);
      throw new NitoCryptoError('WASM_ALLOCATION_FAILED', 'The WASM core could not allocate memory.');
    }

    let responsePointer = 0;
    try {
      const memory = new Uint8Array(this.exports.memory.buffer);
      memory.set(operationBytes, operationPointer);
      memory.set(requestBytes, requestPointer);
      this.progress = onProgress;
      responsePointer = this.exports.nito_wallet_crypto_invoke(operationPointer, requestPointer);
      const rawResponse = readNullTerminatedUtf8(this.exports.memory, responsePointer);
      const envelope = JSON.parse(rawResponse) as CryptoEnvelope<T>;
      if (!envelope.ok) {
        throw new NitoCryptoError(envelope.error.code, envelope.error.message);
      }
      return envelope.result;
    } finally {
      this.progress = undefined;
      const currentMemory = new Uint8Array(this.exports.memory.buffer);
      currentMemory.fill(0, operationPointer, operationPointer + operationBytes.length);
      currentMemory.fill(0, requestPointer, requestPointer + requestBytes.length);
      operationBytes.fill(0);
      requestBytes.fill(0);
      this.exports.nito_wallet_crypto_free_bytes(operationPointer, operationBytes.length);
      this.exports.nito_wallet_crypto_free_bytes(requestPointer, requestBytes.length);
      if (responsePointer) this.exports.nito_wallet_crypto_free(responsePointer);
    }
  }
}

export async function instantiateNitoWasmCrypto(
  source: BufferSource | WebAssembly.Module,
  entropySource: WasmEntropySource = fillWithWebCrypto,
): Promise<NitoWasmCrypto> {
  const state: { exports?: WasmCryptoExports; core?: NitoWasmCrypto } = {};
  const imports = {
    nito_crypto: {
      proof_progress(percent: number) { state.core?.reportProofProgress(percent); },
      fill_random(pointer: number, length: number): number {
        if (!state.exports || pointer < 0 || length <= 0) return 1;
        try {
          const end = pointer + length;
          const memory = new Uint8Array(state.exports.memory.buffer);
          if (!Number.isSafeInteger(end) || end > memory.length) return 1;
          const target = memory.subarray(pointer, end);
          for (let offset = 0; offset < target.length; offset += WEB_CRYPTO_RANDOM_CHUNK_BYTES) {
            entropySource(
              target.subarray(
                offset,
                Math.min(offset + WEB_CRYPTO_RANDOM_CHUNK_BYTES, target.length),
              ),
            );
          }
          return 0;
        } catch {
          new Uint8Array(state.exports.memory.buffer).fill(0, pointer, pointer + length);
          return 1;
        }
      },
    },
  } satisfies WebAssembly.Imports;

  const wasmModule = source instanceof WebAssembly.Module ? source : await WebAssembly.compile(source);
  const instance = await WebAssembly.instantiate(wasmModule, imports);
  if (!isWasmCryptoExports(instance.exports)) {
    throw new NitoCryptoError(
      'INVALID_WASM_MODULE',
      'The WASM module does not expose the expected Nito crypto ABI.',
    );
  }
  state.exports = instance.exports;
  state.core = new NitoWasmCrypto(instance.exports);
  return state.core;
}
