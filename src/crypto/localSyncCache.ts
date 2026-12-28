import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { NITO_NETWORKS, type NitoNetwork } from '../network/nitoNetworks';
import type { OrchardChainSnapshot } from '../network/orchardCompact';
import type { CacheRecord } from '../security/syncCacheStorage';
import type {
  CacheStatistics,
  OpenedCache,
  OrchardAnchor,
  OrchardCheckpoint,
  TransparentCheckpoint,
} from '../wallet/syncCacheTypes';
import {
  CacheVault,
  encodeLocal,
  MAX_CACHE_RECORD,
  requireCache,
} from './cacheVault';
import type { NitoWasmCrypto } from './wasmAbi';

type Page = [lower: string, id: string, count: number];
type Point = OrchardAnchor & {
  id: string;
  size: number;
  pages: Page[];
  saved: number;
};
const HASH = /^[a-f0-9]{64}$/u;
const ID = /^[a-f0-9-]{36}$/u;
const MAX_POINTS = 3;
const MAX_PAGES = 60_000;
const PAGE_GROUP = 64;
const unsigned = (n: number, max = 0xffffffff) =>
  Number.isSafeInteger(n) && n >= 0 && n <= max;
const anchor = ({
  height,
  tip,
  total,
  expectedRoot,
}: OrchardAnchor): OrchardAnchor => ({ height, tip, total, expectedRoot });
const bytes = (row: CacheRecord) => row.ciphertext.length + row.iv.length;

// Keep only confirmed wire data. Each output references its transaction by
// index so neither addresses nor transaction hashes are repeated per output.
function packTransparent({ height, tip, addresses }: TransparentCheckpoint) {
  requireCache(unsigned(height) && HASH.test(tip));
  const rows = addresses.map(({ address, status, history, utxos }) => {
    requireCache(
      typeof address === 'string' &&
        /^[a-zA-Z0-9]{14,100}$/u.test(address) &&
        HASH.test(status) &&
        history.length > 0,
    );
    const txs = history.map((entry) => {
      requireCache(
        entry.address === address &&
          !entry.provisional &&
          HASH.test(entry.txid) &&
          entry.height > 0 &&
          unsigned(entry.height, height),
      );
      return [entry.txid, entry.height] as const;
    });
    const indexes = new Map(txs.map(([id], index) => [id, index]));
    requireCache(indexes.size === txs.length);
    const outputs = utxos.map((u) => {
      const index = indexes.get(u.txid);
      requireCache(
        index !== undefined &&
          txs[index]![1] === u.height &&
          u.address === address &&
          u.confirmations > 0 &&
          unsigned(u.vout) &&
          unsigned(u.valueSats, Number.MAX_SAFE_INTEGER) &&
          (u.blockTime === undefined ||
            unsigned(u.blockTime, Number.MAX_SAFE_INTEGER)) &&
          (u.isCoinbase === undefined || typeof u.isCoinbase === 'boolean') &&
          (u.rawTx === undefined ||
            (typeof u.rawTx === 'string' && /^[0-9a-f]+$/iu.test(u.rawTx))),
      );
      return {
        index,
        vout: u.vout,
        valueSats: u.valueSats,
        blockTime: u.blockTime,
        isCoinbase: u.isCoinbase,
        rawTx: u.rawTx,
      };
    });
    return { address, status, txs, outputs };
  });
  return { height, tip, rows };
}

function unpackTransparent({
  height,
  tip,
  rows,
}: ReturnType<typeof packTransparent>): TransparentCheckpoint {
  requireCache(unsigned(height) && HASH.test(tip) && Array.isArray(rows));
  const addresses = rows.map(({ address, status, txs, outputs }) => {
    const history = txs.map(([txid, block]) => ({
      txid,
      height: block,
      address,
    }));
    const utxos = outputs.map(
      ({ index, vout, valueSats, blockTime, isCoinbase, rawTx }) => {
        const entry = history[index]!;
        return {
          ...entry,
          confirmations: height - entry.height + 1,
          vout,
          valueSats,
          blockTime,
          isCoinbase,
          rawTx,
        };
      },
    );
    return { address, status, history, utxos };
  });
  return { height, tip, addresses };
}

function checkPoints(
  points: unknown,
  network: NitoNetwork,
): asserts points is Point[] {
  requireCache(Array.isArray(points) && points.length <= MAX_POINTS);
  let last = Infinity;
  for (const p of points as Point[]) {
    requireCache(
      unsigned(p.height) &&
        p.height >= NITO_NETWORKS[network].orchardActivationHeight &&
        p.height < last &&
        HASH.test(p.tip) &&
        HASH.test(p.expectedRoot) &&
        unsigned(p.total, 2 ** 32) &&
        ID.test(p.id) &&
        unsigned(p.saved, Number.MAX_SAFE_INTEGER) &&
        unsigned(p.size, MAX_CACHE_RECORD + 28) &&
        Array.isArray(p.pages) &&
        p.pages.length <= MAX_PAGES,
    );
    last = p.height;
    let count = 0,
      prior = '';
    for (const [lower, id, n] of p.pages) {
      requireCache(
        HASH.test(lower) &&
          lower > prior &&
          ID.test(id) &&
          unsigned(n, 255) &&
          n > 0,
      );
      count += n;
      prior = lower;
    }
    requireCache(count === p.total);
  }
}

// A fixed-size record per related action is sufficient to recover origins and
// included transaction ids. No wallet credentials, mempool, or proofs here.
function encodeFrontier(reader: NitoWasmCrypto, point: OrchardCheckpoint) {
  const frontier = reader.saveFrontier();
  try {
    requireCache(
      4 + point.origins.size * 40 + frontier.length <= MAX_CACHE_RECORD &&
        Number(new DataView(frontier.buffer).getBigUint64(4, true)) ===
          point.total &&
        bytesToHex(frontier.subarray(12, 44)) === point.expectedRoot,
    );
    const data = new Uint8Array(4 + point.origins.size * 40 + frontier.length);
    const view = new DataView(data.buffer);
    view.setUint32(0, point.origins.size, true);
    let offset = 4;
    for (const [position, origin] of point.origins) {
      requireCache(
        unsigned(position) &&
          position < point.total &&
          unsigned(origin.height, point.height) &&
          HASH.test(origin.txid),
      );
      view.setUint32(offset, position, true);
      view.setUint32(offset + 4, origin.height, true);
      data.set(hexToBytes(origin.txid), offset + 8);
      offset += 40;
    }
    data.set(frontier, offset);
    return data;
  } finally {
    frontier.fill(0);
  }
}

function decodeFrontier(
  reader: NitoWasmCrypto,
  point: Point,
  data: Uint8Array<ArrayBuffer>,
): OrchardChainSnapshot {
  const view = new DataView(data.buffer, data.byteOffset, data.length);
  const count = view.getUint32(0, true);
  const start = 4 + 40 * count;
  requireCache(
    count <= point.total &&
      start < data.length &&
      data.length + 28 === point.size,
  );
  const origins: OrchardCheckpoint['origins'] = new Map();
  const includedTxids = new Set<string>();
  for (let i = 4; i < start; i += 40) {
    const position = view.getUint32(i, true),
      height = view.getUint32(i + 4, true);
    requireCache(
      position < point.total &&
        !origins.has(position) &&
        height <= point.height,
    );
    const txid = bytesToHex(data.subarray(i + 8, i + 40));
    origins.set(position, { txid, height });
    includedTxids.add(txid);
  }
  const length = data.length - start + point.pages.length * 34;
  requireCache(length <= MAX_CACHE_RECORD);
  const input = new Uint8Array(length);
  try {
    input.set(data.subarray(start));
    let offset = data.length - start;
    for (const [lower, , n] of point.pages) {
      input.set(hexToBytes(lower), offset);
      input[offset + 32] = n;
      offset += 34;
    }
    reader.restoreFrontier(input);
    const { result } = reader.scanBatch({
      start: point.total,
      actions: new Uint8Array(),
      reset: false,
      expectedRoot: point.expectedRoot,
      summarize: true,
    });
    requireCache(
      result && result.notes.every((note) => origins.has(note.position)),
    );
    return { ...anchor(point), origins, includedTxids, result };
  } finally {
    input.fill(0);
  }
}

function referenced(points: Point[]) {
  const rows = new Map<string, number>();
  for (const p of points) {
    rows.set(p.id, p.size);
    for (const [, id, count] of p.pages) rows.set(id, 34 + count * 32 + 28);
  }
  return rows;
}

// The session worker owns this instance. Every committed head references
// immutable, separately authenticated records. Two previous anchors can
// share unchanged pages with the newest one.
export class LocalSyncCache {
  private points: Point[] = [];
  private working = new Map<string, Page>();
  private orchardRevision = '';
  private transparentRevision = '';
  private orchardSize = 0;
  private transparentSize = 0;
  private damaged = false;
  private base?: Point;
  private readonly stats: CacheStatistics = { mode: 'active', bytes: 0 };
  private cold = false;

  constructor(
    private activeVault: CacheVault | undefined,
    private readonly network: NitoNetwork,
  ) {}

  private get vault() {
    requireCache(this.activeVault);
    return this.activeVault;
  }

  close() {
    this.activeVault = undefined;
    this.points = [];
    this.base = undefined;
    this.working.clear();
  }

  private status() {
    return { ...this.stats, bytes: this.orchardSize + this.transparentSize };
  }

  private opened(transparent?: TransparentCheckpoint): OpenedCache {
    return {
      transparent,
      anchors: this.points.map(anchor),
      stats: this.status(),
    };
  }

  async load(): Promise<OpenedCache> {
    const [t, o] = await Promise.all([
      this.vault.head('t'),
      this.vault.head('o'),
    ]);
    this.transparentRevision = t.revision;
    this.orchardRevision = o.revision;
    let transparent: TransparentCheckpoint | undefined;
    if (t.value) {
      try {
        const { block, saved } = t.value as {
          block: ReturnType<typeof packTransparent>;
          saved: number;
        };
        requireCache(unsigned(saved, Number.MAX_SAFE_INTEGER));
        transparent = unpackTransparent(block);
        this.transparentSize = t.size!;
        this.stats.transparentHeight = block.height;
        this.stats.updated = saved;
      } catch {
        this.stats.recovered = true;
      }
    }
    if (o.value) {
      try {
        checkPoints(o.value, this.network);
        this.points = o.value;
        this.orchardSize =
          o.size! +
          [...referenced(this.points).values()].reduce((a, b) => a + b, 0);
        const first = this.points[0];
        if (first) {
          this.stats.orchardHeight = first.height;
          this.stats.updated = Math.max(this.stats.updated ?? 0, first.saved);
        }
      } catch {
        this.damaged = true;
      }
    }
    this.damaged ||= Boolean(o.damaged);
    if (t.damaged || this.damaged) this.stats.recovered = true;
    return this.opened(transparent);
  }

  async saveTransparent(block: TransparentCheckpoint) {
    const saved = Date.now();
    const head = await this.vault.seal(
      't',
      encodeLocal({ block: packTransparent(block), saved }),
    );
    await this.vault.store.commit('t', {
      previous: this.transparentRevision,
      head,
    });
    this.transparentRevision = head.id;
    this.transparentSize = bytes(head);
    this.stats.transparentHeight = block.height;
    this.stats.updated = saved;
    return this.status();
  }

  async restore(reader: NitoWasmCrypto, tip: string) {
    const point = this.points.find((p) => p.tip === tip);
    requireCache(point);
    try {
      const [row] = await this.vault.store.read('o', [point.id]);
      const data = await this.vault.open('frontier', row, point.id);
      try {
        requireCache(this.activeVault);
        const restored = decodeFrontier(reader, point, data);
        this.base = point;
        this.working = new Map(point.pages.map((p) => [p[0], p]));
        this.cold = point.pages.length > 0;
        this.stats.resumedHeight = point.height;
        return { restored, stats: this.status() };
      } finally {
        data.fill(0);
      }
    } catch (error) {
      this.stats.recovered = true;
      throw error;
    }
  }

  resetReader() {
    this.base = undefined;
    this.cold = false;
    this.working.clear();
    delete this.stats.resumedHeight;
  }

  get needsPages() {
    return this.cold;
  }
  async hydrate(
    reader: NitoWasmCrypto,
    actions: Uint8Array,
    matches: Uint8Array,
  ) {
    const missing = reader.missingPages(actions, matches);
    try {
      for (let offset = 0; offset < missing.length; offset += 32 * PAGE_GROUP) {
        const pages: Page[] = [];
        for (
          let j = offset;
          j < Math.min(offset + 32 * PAGE_GROUP, missing.length);
          j += 32
        ) {
          const page = this.working.get(
            bytesToHex(missing.subarray(j, j + 32)),
          );
          requireCache(page);
          pages.push(page);
        }
        const rows = await this.vault.store.read(
          'o',
          pages.map((p) => p[1]),
        );
        const installed = await Promise.allSettled(
          pages.map(async ([lower, id, count], i) => {
            const page = await this.vault.open(
              'page',
              rows[i],
              id,
              34 + count * 32,
            );
            try {
              requireCache(
                page.length === 34 + count * 32 &&
                  bytesToHex(page.subarray(0, 32)) === lower,
              );
              reader.installPage(page);
            } finally {
              page.fill(0);
            }
          }),
        );
        requireCache(
          installed.every((result) => result.status === 'fulfilled'),
        );
      }
    } catch (error) {
      this.stats.recovered = true;
      this.damaged = true;
      throw error;
    } finally {
      missing.fill(0);
    }
  }

  private async collectPages(reader: NitoWasmCrypto, add: CacheRecord[]) {
    let written = 0;
    for (;;) {
      const chunk = reader.takeChangedPages();
      if (!chunk.length) return;
      written += chunk.length;
      try {
        requireCache(written <= 64 * 1024 * 1024);
        const view = new DataView(chunk.buffer);
        const pending: Promise<void>[] = [];
        for (let offset = 0; offset < chunk.length;) {
          const lower = bytesToHex(chunk.subarray(offset, offset + 32));
          const count = view.getUint16(offset + 32, true);
          const end = offset + 34 + count * 32;
          requireCache(end <= chunk.length && count > 0 && count <= 255);
          pending.push(
            this.vault.seal('page', chunk.subarray(offset, end)).then((row) => {
              this.working.set(lower, [lower, row.id, count]);
              add.push(row);
            }),
          );
          offset = end;
        }
        const encrypted = await Promise.allSettled(pending);
        requireCache(
          encrypted.every((result) => result.status === 'fulfilled'),
        );
        requireCache(this.working.size <= MAX_PAGES);
      } finally {
        chunk.fill(0);
      }
    }
  }

  async saveOrchard(reader: NitoWasmCrypto, checkpoint: OrchardCheckpoint) {
    const saved = Date.now();
    const add: CacheRecord[] = [];
    // Keep only predecessors of the actual starting point. A fork or a bad
    // newer record must not become the next restart point after a rollback.
    const previous =
      this.base && !this.damaged
        ? this.points.filter(
            (p) =>
              p.height <= this.base!.height && p.height < checkpoint.height,
          )
        : [];
    const base = previous[0];
    let next: Point;
    if (
      base &&
      base.total === checkpoint.total &&
      base.expectedRoot === checkpoint.expectedRoot
    ) {
      // No new actions. Reuse the ciphertext, including the witness tree.
      next = { ...base, ...anchor(checkpoint), saved };
      previous.shift();
    } else {
      await this.collectPages(reader, add);
      const frontier = await this.vault.seal(
        'frontier',
        encodeFrontier(reader, checkpoint),
      );
      add.push(frontier);
      const pages = Array.from(this.working.values()).sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      next = {
        ...anchor(checkpoint),
        id: frontier.id,
        size: bytes(frontier),
        saved,
        pages,
      };
    }
    const points = [next, ...previous.slice(0, MAX_POINTS - 1)];
    checkPoints(points, this.network);
    const kept = referenced(points);
    const discard = this.damaged
      ? 'all'
      : [...referenced(this.points).keys()].filter((id) => !kept.has(id));
    const head = await this.vault.seal('o', encodeLocal(points));
    await this.vault.store.commit('o', {
      previous: this.orchardRevision,
      head,
      add,
      discard,
    });
    this.damaged = false;
    this.points = points;
    this.base = next;
    this.orchardRevision = head.id;
    this.orchardSize =
      bytes(head) + [...kept.values()].reduce((a, b) => a + b, 0);
    this.stats.orchardHeight = checkpoint.height;
    this.stats.updated = saved;
    return this.opened();
  }

  async reset() {
    await this.vault.store.reset();
    this.close();
  }
}
