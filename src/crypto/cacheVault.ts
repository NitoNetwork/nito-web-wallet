import { bytesToHex } from '@noble/hashes/utils.js';
import { NITO_NETWORKS, type NitoNetwork } from '../network/nitoNetworks';
import {
  SyncStorage,
  type CacheRecord,
  type CacheSection,
} from '../security/syncCacheStorage';
import { openBytes, sealBytes } from './secretVault';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const domain = 'nito-wallet-web:sync:v1';
export const MAX_CACHE_RECORD = 16 * 1024 * 1024;
export const encodeLocal = (data: unknown) =>
  encoder.encode(JSON.stringify(data));
export const decodeLocal = (data: Uint8Array): unknown =>
  JSON.parse(decoder.decode(data));

export function requireCache(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid local checkpoint.');
}

export class CacheVault {
  private constructor(
    private readonly key: CryptoKey,
    private readonly context: string,
    readonly store: Pick<SyncStorage, 'read' | 'commit' | 'reset'>,
  ) {}

  static async create(
    material: Uint8Array<ArrayBuffer>,
    network: NitoNetwork,
    grant: string,
    createStore = (slot: string): CacheVault['store'] =>
      new SyncStorage(grant, slot),
  ) {
    let derived: Uint8Array | undefined;
    try {
      requireCache(material.length === 32 && /^[0-9a-f-]{36}$/u.test(grant));
      const context = `${domain}:${NITO_NETWORKS[network].genesisHash}:${grant}`;
      // Split one PBKDF2 block into a non-extractable AES key and a disjoint
      // opaque locator. The public profile salt cannot unlock a wallet.
      const source = await crypto.subtle.importKey(
        'raw',
        material,
        'PBKDF2',
        false,
        ['deriveBits'],
      );
      derived = new Uint8Array(
        await crypto.subtle.deriveBits(
          {
            name: 'PBKDF2',
            hash: 'SHA-512',
            salt: encoder.encode(context),
            iterations: 220_000,
          },
          source,
          384,
        ),
      );
      const key = await crypto.subtle.importKey(
        'raw',
        derived.subarray(0, 32) as BufferSource,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
      const slot = bytesToHex(derived.subarray(32));
      return new CacheVault(key, `${context}:${slot}`, createStore(slot));
    } finally {
      material.fill(0);
      derived?.fill(0);
    }
  }

  async seal(
    purpose: CacheSection | 'frontier' | 'page',
    data: Uint8Array,
  ): Promise<CacheRecord> {
    try {
      requireCache(data.length > 0 && data.length <= MAX_CACHE_RECORD);
      const id = crypto.randomUUID();
      const sealed = await sealBytes(
        data,
        this.key,
        `${this.context}:${purpose}:${id}`,
      );
      return { id, ...sealed };
    } finally {
      data.fill(0);
    }
  }

  async open(
    purpose: CacheSection | 'frontier' | 'page',
    row: CacheRecord | undefined,
    id: string,
    limit = MAX_CACHE_RECORD,
  ) {
    requireCache(
      row &&
        row.id === id &&
        /^[0-9a-f-]{36}$/u.test(id) &&
        row.iv instanceof Uint8Array &&
        row.iv.length === 12 &&
        row.ciphertext instanceof Uint8Array &&
        row.ciphertext.length <= limit + 16,
    );
    return openBytes(row, this.key, `${this.context}:${purpose}:${id}`);
  }

  async head(section: CacheSection) {
    const [row] = await this.store.read(section, ['']);
    const revision = row?.id ?? '';
    if (row === undefined) return { revision };
    try {
      if (
        row &&
        typeof row === 'object' &&
        Object.keys(row).length === 1 &&
        /^[0-9a-f-]{36}$/u.test(revision)
      )
        return { revision };
      const content = await this.open(section, row, revision);
      try {
        return {
          revision,
          value: decodeLocal(content),
          size: content.length + 28,
        };
      } finally {
        content.fill(0);
      }
    } catch {
      return { revision, damaged: true };
    }
  }
}
