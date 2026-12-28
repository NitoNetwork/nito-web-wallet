import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { entropyToMnemonic } from '@scure/bip39';
import { wordlist } from '@scure/bip39/wordlists/english.js';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  CacheRecord,
  CacheSection,
  CacheWrite,
} from '../security/syncCacheStorage';
import type {
  OrchardCheckpoint,
  TransparentCheckpoint,
} from '../wallet/syncCacheTypes';
import { CacheVault, encodeLocal } from './cacheVault';
import { LocalSyncCache } from './localSyncCache';
import { instantiateNitoWasmCrypto, type NitoWasmCrypto } from './wasmAbi';
import vector from './fixtures/orchard-checkpoints.json';

// Synthetic payments from orchard_scan/binary/tests.rs. They exercise both
// branches, a distant receiver, a zero-value action and two later spends.
const fixture = {
  mnemonic: entropyToMnemonic(new Uint8Array(16).fill(42), wordlist),
  bip39Passphrase: 'binary scan',
};
const grant = crypto.randomUUID();
const genesisHeight = 1_165_432;
const hash = (n: number) => n.toString(16).padStart(64, '0');
let compiled: WebAssembly.Module;
beforeAll(async () => {
  compiled = await WebAssembly.compile(
    await readFile(resolve('public/wasm/nito_wallet_crypto_web.wasm')),
  );
});

function memoryStore() {
  const rows = new Map<string, CacheRecord>();
  return {
    rows,
    read: vi.fn(async (section: CacheSection, ids: string[]) =>
      ids.map((id) => rows.get(section + id)),
    ),
    reset: vi.fn(async () => {
      rows.clear();
    }),
    commit: vi.fn(async (section: CacheSection, change: CacheWrite) => {
      if ((rows.get(section)?.id ?? '') !== change.previous)
        throw new Error('Stale revision');
      if (change.discard === 'all') {
        for (const key of rows.keys())
          if (key.startsWith(section)) rows.delete(key);
      } else {
        for (const id of change.discard ?? []) rows.delete(section + id);
      }
      for (const row of change.add ?? []) rows.set(section + row.id, row);
      rows.set(section, change.head);
    }),
  };
}

async function setup(store = memoryStore()) {
  const reader = await instantiateNitoWasmCrypto(compiled);
  reader.invoke('prepareOrchardReader', fixture);
  const material = reader.cacheMaterial(fixture);
  const vault = await CacheVault.create(
    material,
    'mainnet',
    grant,
    () => store,
  );
  expect(material.every((b) => b === 0)).toBe(true);
  const cache = new LocalSyncCache(vault, 'mainnet');
  const opened = await cache.load();
  return { reader, cache, store, opened, vault };
}

function batch(start: number, end: number) {
  const actions = Uint8Array.from(
    Buffer.from(
      vector.actions
        .slice(start, end)
        .map((a) => a.nullifier + a.cmx + a.ephemeralKey + a.compactCiphertext)
        .join(''),
      'hex',
    ),
  );
  return {
    start,
    reset: !start,
    actions,
    expectedRoot: vector.roots[end]!,
    summarize: true,
  };
}

function checkpoint(total: number, related: number[]): OrchardCheckpoint {
  return {
    height: genesisHeight + total,
    tip: hash(total),
    total,
    expectedRoot: vector.roots[total]!,
    origins: new Map(
      related.map((position) => [
        position,
        { height: genesisHeight + position, txid: hash(position + 100) },
      ]),
    ),
  };
}

function witnesses(reader: NitoWasmCrypto, total: number) {
  return reader.invoke('getOrchardWitnesses', {
    expectedRoot: vector.roots[total],
    positions: [1, 4],
  });
}

describe('encrypted wallet sync records', () => {
  it('authenticates the record kind, identity, network, profile and actual wallet', async () => {
    const { vault, reader, store } = await setup();
    const data = encodeLocal({ test: 'private metadata' });
    const row = await vault.seal('page', data);
    expect(data.every((b) => b === 0)).toBe(true);
    const second = await vault.seal(
      'page',
      encodeLocal({ test: 'private metadata' }),
    );
    expect(second.iv).not.toEqual(row.iv);
    expect(row.ciphertext).not.toEqual(second.ciphertext);
    expect(Object.keys(row).sort()).toEqual(['ciphertext', 'id', 'iv']);
    await expect(vault.open('frontier', row, row.id)).rejects.toThrow();
    await expect(
      vault.open('page', { ...row, id: second.id }, second.id),
    ).rejects.toThrow();
    const slots = new Set<string>();
    for (const [network, profile, pass] of [
      ['mainnet', grant, fixture.bip39Passphrase],
      ['testnet', grant, fixture.bip39Passphrase],
      ['mainnet', crypto.randomUUID(), fixture.bip39Passphrase],
      ['mainnet', grant, 'different'],
    ] as const) {
      const material = reader.cacheMaterial({
        ...fixture,
        bip39Passphrase: pass,
      });
      const other = await CacheVault.create(
        material,
        network,
        profile,
        (slot) => {
          slots.add(slot);
          return store;
        },
      );
      const read = other.open('page', row, row.id);
      if (slots.size === 1)
        await expect(read).resolves.toEqual(
          encodeLocal({ test: 'private metadata' }),
        );
      else await expect(read).rejects.toThrow();
    }
    expect(slots.size).toBe(4);
    row.ciphertext[0] ^= 1;
    await expect(vault.open('page', row, row.id)).rejects.toThrow();
  });

  it('packs only confirmed public inputs, drops UI enrichment and rejects stale writers', async () => {
    const { store, cache, vault } = await setup();
    const address = 'nito1qw508d6qejxtdg4y5r3zarvary0c5xw7kfauqqr';
    const entry = { address, txid: hash(25), height: 100 };
    const output = {
      ...entry,
      valueSats: 101,
      vout: 0,
      confirmations: 4,
      isCoinbase: false,
    };
    const block: TransparentCheckpoint = {
      height: 103,
      tip: hash(103),
      addresses: [
        {
          address,
          status: hash(62),
          history: [{ ...entry, counterparty: 'not persisted' }],
          utxos: [output],
        },
      ],
    };
    const other = new LocalSyncCache(vault, 'mainnet');
    await other.load();
    await cache.saveTransparent(block);
    const plain = (await vault.head('t')).value;
    expect(JSON.stringify(plain)).not.toContain('not persisted');
    expect(JSON.stringify(plain).split(address)).toHaveLength(2);
    expect(
      (await new LocalSyncCache(vault, 'mainnet').load()).transparent
        ?.addresses[0],
    ).toMatchObject({
      address,
      history: [entry],
      utxos: [output],
    });
    await expect(other.saveTransparent(block)).rejects.toThrow(
      'Stale revision',
    );
    block.addresses[0].history[0].provisional = true;
    await expect(cache.saveTransparent(block)).rejects.toThrow();
    store.rows.get('t')!.iv[0] ^= 1;
    const damaged = await new LocalSyncCache(vault, 'mainnet').load();
    expect(damaged.transparent).toBeUndefined();
    expect(damaged.stats.recovered).toBe(true);
  });

  it('recovers matching notes, witnesses and spends without opening historical pages on login', async () => {
    const first = await setup();
    const initial = first.reader.scanBatch(batch(0, 7));
    expect(initial.result?.confirmedSats).toBe('321');
    expect(initial.result?.usedIndices).toContain(1_000_000);
    const point = checkpoint(7, initial.related);
    await first.cache.saveOrchard(first.reader, point);
    const restarted = await setup(first.store);
    expect(restarted.opened.anchors).toHaveLength(1);
    restarted.store.read.mockClear();
    const { restored } = await restarted.cache.restore(
      restarted.reader,
      point.tip,
    );
    expect(restored.origins).toEqual(point.origins);
    expect(restored.result).toEqual(initial.result);
    expect(witnesses(restarted.reader, 7)).toEqual(witnesses(first.reader, 7));
    expect(restarted.store.read).toHaveBeenCalledTimes(1);
    const delta = batch(7, 15);
    const matches = restarted.reader.trialDecrypt(7, delta.actions);
    await restarted.cache.hydrate(restarted.reader, delta.actions, matches);
    expect(restarted.store.read).toHaveBeenCalledTimes(2);
    const updated = restarted.reader.scanBatch(delta, matches);
    const complete = first.reader.scanBatch(batch(0, 15));
    expect(updated.result).toEqual(complete.result);
    expect(updated.result?.confirmedSats).toBe('708');
    expect(witnesses(restarted.reader, 15)).toEqual(
      witnesses(first.reader, 15),
    );
    const saved = checkpoint(15, complete.related);
    await restarted.cache.saveOrchard(restarted.reader, saved);
    const after = await setup(first.store);
    expect(after.opened.anchors.map((p) => p.total)).toEqual([15, 7]);
    expect(
      (await after.cache.restore(after.reader, saved.tip)).restored.result,
    ).toEqual(complete.result);
    expect(
      (await after.cache.restore(after.reader, point.tip)).restored.result,
    ).toEqual(initial.result);
    const fork = { ...point, height: point.height + 1, tip: hash(18) };
    await after.cache.saveOrchard(after.reader, fork);
    expect(after.store.commit.mock.lastCall?.[1].add).toEqual([]);
    expect(after.store.rows.size).toBe(3);
    const forked = await setup(first.store);
    expect(forked.opened.anchors.map((p) => p.tip)).toEqual([fork.tip]);
    expect(
      (await forked.cache.restore(forked.reader, fork.tip)).restored.result,
    ).toEqual(initial.result);
  });

  it('rejects missing pages and cannot silently treat them as empty after erasure', async () => {
    const { reader, cache, store, vault } = await setup();
    const { related } = reader.scanBatch(batch(0, 7));
    const saved = checkpoint(7, related);
    await cache.saveOrchard(reader, saved);
    const cold = new LocalSyncCache(vault, 'mainnet');
    await cold.load();
    await cold.restore(reader, saved.tip);
    const page = [...store.rows.values()].find(
      (row) => row.ciphertext.length === 34 + 32 * 7 + 16,
    )!;
    store.rows.delete('o' + page.id);
    const delta = batch(7, 11);
    const matches = reader.trialDecrypt(7, delta.actions);
    await expect(
      cold.hydrate(reader, delta.actions, matches),
    ).rejects.toThrow();
    cold.close();
    await expect(
      cold.hydrate(reader, delta.actions, matches),
    ).rejects.toThrow();
    await expect(cold.load()).rejects.toThrow();
    expect(() => reader.scanBatch(delta, matches)).toThrow();
    expect(reader.scanBatch(batch(0, 11)).result?.confirmedSats).toBe('454');
  });

  it('bounds the number of saved revisions and discards corrupt authenticated heads', async () => {
    const { reader, cache, store, vault } = await setup();
    const related: number[] = [];
    for (let n = 1; n <= 5; n++) {
      related.push(...reader.scanBatch(batch(n - 1, n)).related);
      await cache.saveOrchard(reader, checkpoint(n, related));
    }
    expect(store.rows.size).toBe(7);
    const cold = new LocalSyncCache(vault, 'mainnet');
    expect((await cold.load()).anchors.map((p) => p.total)).toEqual([5, 4, 3]);
    store.rows.get('o')!.ciphertext[1] ^= 128;
    const damaged = new LocalSyncCache(vault, 'mainnet');
    const opened = await damaged.load();
    expect(opened.anchors).toEqual([]);
    expect(opened.stats.recovered).toBe(true);
    const full = reader.scanBatch(batch(0, 7));
    await damaged.saveOrchard(reader, checkpoint(7, full.related));
    expect(store.rows.size).toBe(3);
    await damaged.reset();
    expect(store.rows.size).toBe(0);
  });
});
