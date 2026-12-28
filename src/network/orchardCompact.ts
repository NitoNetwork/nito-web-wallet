import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { ElectrumRpcError } from './electrum';
import type { SyncCacheClient } from '../wallet/syncCacheClient';
import type { OrchardAnchor } from '../wallet/syncCacheTypes';
import { NITO_NETWORKS, orchardWalletActive, type NitoNetwork } from './nitoNetworks';

export type OrchardCompactAction = {
  position: number;
  nullifier: string;
  cmx: string;
  ephemeralKey: string;
  compactCiphertext: string;
};

type OrchardElectrumPort = {
  readonly blockHeight?: number;
  readonly tipHash?: string;
  readonly orchardCompactV3?: boolean;
  request<T>(method: string, params?: unknown[], onResponseLength?: (characters: number) => void): Promise<T>;
};

export type OrchardScanResult = {
  confirmedSats: string;
  notes: { position: number; valueSats: string; nullifier?: string }[];
  usedIndices: number[];
};

export type OrchardBatch = {
  start: number;
  reset: boolean;
  // Contiguous nullifier, cmx, ephemeral key and compact ciphertext records.
  // Each batch owns its buffer, which the worker can take by transfer.
  actions: Uint8Array;
  expectedRoot?: string;
  summarize?: boolean;
};
export type OrchardBatchResult = { related: number[]; result: OrchardScanResult | null };
export type OrchardWitness = { action: OrchardCompactAction; path: string[] };
type Origin = { txid: string; height: number };
type Checkpoint = {
  height: number;
  tip: string;
  expectedRoot: string;
  total: number;
  origins: Map<number, Origin>;
  includedTxids: Set<string>;
  result?: OrchardScanResult;
  scanStart?: { height: number; total: number };
};
export type OrchardChainSnapshot = Checkpoint & { result: OrchardScanResult };
export type OrchardScanCursor = { checkpoint?: Checkpoint; complete?: OrchardChainSnapshot };

const MAX_PAGE_BLOCKS = 1_000;
const MAX_PAGE_ACTIONS = 2_000;
// Leave space below ElectrumX's 350,000-byte minimum MAX_SEND for the envelope and density changes.
const TARGET_PAGE_BYTES = 330 * 1024;
const PAGE_OVERHEAD_BYTES = 640;
const MAX_ACTIONS_PER_BATCH = 512;
const TARGET_WORKER_BATCH_MS = 500;
const RPC = 'blockchain.nito.private.v2.';
const PACKED_RANGE = 'blockchain.nito.private.v3.get_compact_range';
const PACKED_ACTION_BYTES = 185;
const SCAN_ACTION_BYTES = 148;

export class OrchardAnchorChangedError extends Error {
  constructor() {
    super('The Orchard anchor no longer matches the active chain.');
    this.name = 'OrchardAnchorChangedError';
  }
}

function invalid(): never {
  throw new Error('Inconsistent Orchard index snapshot.');
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || !value || Array.isArray(value))
    return invalid();
  return value as Record<string, unknown>;
}

function hex(value: unknown, length: number): string {
  if (
    typeof value !== 'string' ||
    value.length !== length ||
    !/^[0-9a-f]+$/u.test(value)
  )
    return invalid();
  return value;
}

function unsigned(value: unknown, max: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > max
  )
    return invalid();
  return value;
}

function checkIdentity(value: Record<string, unknown>, network: NitoNetwork, version: 2 | 3 = 2) {
  if (
    value.api_version !== version ||
    value.network !== network ||
    value.genesis_hash !== NITO_NETWORKS[network].genesisHash ||
    value.tree !== 'orchard' ||
    value.hash !== 'sinsemilla' ||
    value.depth !== 32 ||
    value.commitment_encoding !== 'raw-le' ||
    value.available !== true
  )
    invalid();
}

// Strict decoding rejects nonzero padding bits. Exact encoded and decoded
// sizes (derived from tree counts) exclude whitespace and truncation.
function decodeActions(payload: unknown, length: number): Uint8Array {
  const size = length * PACKED_ACTION_BYTES;
  if (typeof payload !== 'string' || payload.length !== 4 * Math.ceil(size / 3)) invalid();
  try {
    const bytes = Uint8Array as typeof Uint8Array & {
      fromBase64?(data: string, options: { lastChunkHandling: 'strict' }): Uint8Array;
    };
    if (bytes.fromBase64) {
      const decoded = bytes.fromBase64(payload, { lastChunkHandling: 'strict' });
      if (decoded.length !== size) invalid();
      return decoded;
    }
    const binary = atob(payload);
    if (binary.length !== size || btoa(binary) !== payload) invalid();
    const decoded = new Uint8Array(size);
    for (let i = 0; i < size; i++) decoded[i] = binary.charCodeAt(i);
    return decoded;
  } catch {
    return invalid();
  }
}

export async function assertOrchardAnchor(
  client: OrchardElectrumPort,
  height: number,
  tip: string,
  signal: AbortSignal,
) {
  const blockHash = await readHeaderHash(client, height, signal);
  if (blockHash !== tip) throw new OrchardAnchorChangedError();
}

export async function readHeaderHash(client: OrchardElectrumPort, height: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const header = hex(
    await client.request<unknown>('blockchain.block.header', [height]),
    160,
  );
  signal.throwIfAborted();
  return headerHash(header);
}

function headerHash(header: string) {
  return bytesToHex(sha256(sha256(hexToBytes(header))).reverse());
}

function checkCurrentTip(client: OrchardElectrumPort, height: number, tip: string) {
  if (client.blockHeight !== undefined && (client.blockHeight !== height || client.tipHash !== tip)) invalid();
}

export async function readOrchardState(client: OrchardElectrumPort, signal: AbortSignal, network: NitoNetwork) {
  signal.throwIfAborted();
  const state = record(await client.request(`${RPC}get_state`));
  checkIdentity(state, network);
  const activation = NITO_NETWORKS[network].orchardActivationHeight;
  const height = unsigned(state.height, 0xffffffff);
  if (
    state.synced !== true ||
    state.daemon_height !== height ||
    state.activation_height !== activation || !orchardWalletActive(network, height)
  )
    invalid();
  const tip = hex(state.block_hash, 64);
  const expectedRoot = hex(state.orchard_root, 64);
  const total = unsigned(state.action_count, 2 ** 32);
  await assertOrchardAnchor(client, height, tip, signal);
  signal.throwIfAborted();
  checkCurrentTip(client, height, tip);
  return { height, tip, expectedRoot, total };
}

// The generator advances only after the previous range has been validated.
// Its cursor is public chain data. Wallet checkpoints advance separately, after
// the worker has checked the page root and reported the related transactions.
async function* verifiedPages(
  client: OrchardElectrumPort,
  signal: AbortSignal,
  network: NitoNetwork,
  state: Awaited<ReturnType<typeof readOrchardState>>,
  resume?: Checkpoint,
) {
  const { height, tip, expectedRoot, total } = state;
  const start = NITO_NETWORKS[network].orchardActivationHeight;
  let next = resume ? resume.height + 1 : start;
  let parent = resume?.tip ?? (next ? await readHeaderHash(client, next - 1, signal) : null);
  let count = resume?.total ?? 0;
  let previousRoot = resume?.expectedRoot;
  let recentActionsPerBlock = 0;
  let bytesPerBlock = 320;
  let bytesPerAction = 768;
  let retryLimit = MAX_PAGE_BLOCKS;
  const rejectedEnds: number[] = [];
  let acceptedAfterRetry: { blocks: number; density: number } | undefined;
  let packed = client.orchardCompactV3 === true;

  while (next <= height) {
    signal.throwIfAborted();
    checkCurrentTip(client, height, tip);
    const remaining = height - next + 1;
    const density = count === total ? 0 : Math.max(recentActionsPerBlock, (total - count) / remaining);
    // Keep a successful backoff for comparable pages, but let sparse stretches grow again.
    if (acceptedAfterRetry && (density < acceptedAfterRetry.density / 2 || density > acceptedAfterRetry.density * 2)) {
      acceptedAfterRetry = undefined;
    }
    const estimatedSize = Math.floor((TARGET_PAGE_BYTES - PAGE_OVERHEAD_BYTES) / (bytesPerBlock + bytesPerAction * density));
    const end = rejectedEnds.at(-1) ?? height + 1;
    // v3 fits whole blocks to its own byte budget. v2 needs a client-side estimate.
    const pageSize = packed ? Math.min(end - next, retryLimit)
      : Math.min(end - next, retryLimit, acceptedAfterRetry?.blocks ?? MAX_PAGE_BLOCKS, Math.max(1, estimatedSize));
    let page: Record<string, unknown>;
    let responseLength = 0;
    try {
      const method = packed ? PACKED_RANGE : `${RPC}get_compact_range`;
      page = record(await client.request(method, [next, pageSize, tip], (length) => { responseLength = length; }));
    } catch (error) {
      if (packed && error instanceof ElectrumRpcError && error.code === -32601) {
        packed = false;
        continue;
      }
      // aiorpcx can reject an entire response under the server's MAX_SEND.
      // A stale tip, invalid snapshot or oversized single block cannot be fixed by this retry.
      if (pageSize === 1 || !(error instanceof ElectrumRpcError) || error.code !== -32600 ||
          !/^response too large \(over [\d,]+ bytes\)?$/u.test(error.message)) throw error;
      // Finish both halves of this interval before growing past its end. Otherwise an
      // empty first half repeatedly leads the estimator back across the same dense blocks.
      if (rejectedEnds.at(-1) !== next + pageSize) rejectedEnds.push(next + pageSize);
      retryLimit = Math.floor(pageSize / 2);
      continue;
    }
    signal.throwIfAborted();
    checkIdentity(page, network, packed ? 3 : 2);
    if (packed && page.start_height !== next) invalid();
    if (page.height !== height || page.block_hash !== tip || page.orchard_root !== expectedRoot ||
        page.action_count !== total || !Array.isArray(page.blocks) || !page.blocks.length ||
        page.blocks.length > pageSize || page.count !== page.blocks.length) invalid();

    // Bound the allocation before decoding any block. Keep txids in display
    // order on this side of the worker and format only those related to us.
    const finalCount = unsigned(record(page.blocks.at(-1)).action_count, total);
    const pageStart = count;
    const pageCount = finalCount - pageStart;
    if (pageCount < 0 || pageCount > MAX_PAGE_ACTIONS) invalid();
    const actions = new Uint8Array(pageCount * SCAN_ACTION_BYTES);
    const txids = new Uint8Array(pageCount * 32);
    const heights = new Uint32Array(pageCount);
    let root = '';
    for (const value of page.blocks) {
      const block = record(value);
      if (block.height !== next || next > height || block.previous_block_hash !== parent) invalid();
      const length = unsigned(block.action_count, finalCount) - count;
      if (length < 0) invalid();
      const hash = hex(block.block_hash, 64);
      if (next === 0 && hash !== NITO_NETWORKS[network].genesisHash) invalid();
      const index = count - pageStart;
      if (length) heights.fill(next, index, index + length);
      if (packed && !length) {
        if (block.actions !== '') invalid();
      } else if (packed) {
        const bytes = decodeActions(block.actions, length);
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        for (let i = 0; i < length; i++) {
          const offset = i * PACKED_ACTION_BYTES;
          if (bytes[offset] !== 1 || view.getUint32(offset + 1, true) !== count + i) invalid();
          txids.set(bytes.subarray(offset + 5, offset + 37), (index + i) * 32);
          actions.set(bytes.subarray(offset + 37, offset + PACKED_ACTION_BYTES), (index + i) * SCAN_ACTION_BYTES);
        }
      } else {
        if (!Array.isArray(block.actions) || block.actions.length !== length) invalid();
        for (let i = 0; i < length; i++) {
          const action = record(block.actions[i]);
          if (action.height !== next || action.action_version !== 1 || action.commitment_index !== count + i) invalid();
          const offset = (index + i) * SCAN_ACTION_BYTES;
          txids.set(hexToBytes(hex(action.txid, 64)), (index + i) * 32);
          actions.set(hexToBytes(hex(action.nullifier, 64)), offset);
          actions.set(hexToBytes(hex(action.cmx, 64)), offset + 32);
          actions.set(hexToBytes(hex(action.ephemeral_key, 64)), offset + 64);
          actions.set(hexToBytes(hex(action.compact_ciphertext, 104)), offset + 96);
        }
      }
      count += length;
      root = hex(block.orchard_root, 64);
      if (!length && previousRoot && previousRoot !== root) invalid();
      previousRoot = root;
      parent = hash;
      next++;
    }
    const done = next > height;
    if (page.next_height !== next || page.more !== !done || !parent ||
        (done && (parent !== tip || count !== total || root !== expectedRoot))) invalid();
    if (packed) {
      if (headerHash(hex(page.last_header, 160)) !== parent) throw new OrchardAnchorChangedError();
    } else {
      await assertOrchardAnchor(client, next - 1, parent, signal);
    }
    recentActionsPerBlock = pageCount / page.blocks.length;
    while (rejectedEnds.length && next >= rejectedEnds[rejectedEnds.length - 1]!) rejectedEnds.pop();
    if (pageCount && count === total) rejectedEnds.length = 0;
    if (retryLimit < MAX_PAGE_BLOCKS) {
      acceptedAfterRetry = { blocks: pageSize, density: recentActionsPerBlock };
      retryLimit = MAX_PAGE_BLOCKS;
    }
    // The v2 compact JSON is ASCII. Use the actual frame length, including JSON spacing,
    // without serializing or copying the page again. Fit the more frequent record type.
    if (!packed && responseLength > PAGE_OVERHEAD_BYTES) {
      const bodyBytes = responseLength - PAGE_OVERHEAD_BYTES;
      if (recentActionsPerBlock >= 1) {
        bytesPerAction = Math.max(360, (bodyBytes - bytesPerBlock * page.blocks.length) / pageCount);
      } else {
        bytesPerBlock = Math.max(192, (bodyBytes - bytesPerAction * pageCount) / page.blocks.length);
      }
    }
    yield { actions, heights, txids, pageCount,
      checkpoint: { height: next - 1, tip: parent, expectedRoot: root, total: count } };
  }
}

/** Read public chain data only. No note identifiers or wallet keys are queried. */
export async function readOrchardSnapshot(
  client: OrchardElectrumPort,
  signal: AbortSignal,
  cache: OrchardScanCursor,
  network: NitoNetwork,
  scan: (batch: OrchardBatch) => Promise<OrchardBatchResult>,
  onProgress?: (percent: number) => void,
  local?: Pick<SyncCacheClient, 'checkpoints' | 'restore' | 'saveOrchard'>,
): Promise<OrchardChainSnapshot> {
  const state = await readOrchardState(client, signal, network);
  signal.throwIfAborted();
  const { height, tip, expectedRoot, total } = state;
  let old = cache.checkpoint;
  const sameTip = (point: OrchardAnchor) => point.height === height && point.tip === tip &&
    point.expectedRoot === expectedRoot && point.total === total;
  const isAncestor = async (point: OrchardAnchor) =>
    point.height < height && point.total <= total &&
      await readHeaderHash(client, point.height, signal) === point.tip;
  let resume = old && await isAncestor(old) ? old : undefined;
  // Authenticate the live network before importing anything into the reader.
  // Prefer the newest surviving ancestor, including after a shallow reorg.
  if (local && !resume && !(old?.result && sameTip(old))) {
    for (const point of await local.checkpoints()) {
      signal.throwIfAborted();
      if (point.total === total && point.expectedRoot !== expectedRoot) continue;
      if (!sameTip(point) && !await isAncestor(point)) continue;
      cache.checkpoint = cache.complete = undefined;
      old = undefined;
      const restored = await local.restore(point.tip);
      if (!restored) continue;
      cache.checkpoint = cache.complete = restored;
      old = restored;
      if (point.height < height) resume = restored;
      signal.throwIfAborted();
      checkCurrentTip(client, height, tip);
      break;
    }
  }
  // The reader can finish just as the connection drops. readOrchardState
  // has now rechecked the index and anchor on the current connection.
  if (old?.result && sameTip(old)) {
    if (cache.complete && old === cache.complete) return cache.complete;
    cache.complete = { ...old, result: old.result };
    cache.checkpoint = cache.complete;
    return cache.complete;
  }

  // The tree is append-only. A verified ancestor with the same leaf count
  // and root requires no new actions. Never infer an empty initial history.
  if (resume && resume === cache.complete && resume.total === total && resume.expectedRoot === expectedRoot) {
    await assertOrchardAnchor(client, height, tip, signal);
    signal.throwIfAborted();
    checkCurrentTip(client, height, tip);
    cache.complete = { ...cache.complete, height, tip };
    cache.checkpoint = cache.complete;
    if (local) {
      await local.saveOrchard(cache.complete, true);
      signal.throwIfAborted();
      checkCurrentTip(client, height, tip);
    }
    return cache.complete;
  }
  // Count work completed locally, never ranges merely fetched ahead. A full
  // balance starts a new interval, a partial checkpoint resumes the scan.
  const scanStart = resume && resume === cache.complete
    ? { height: resume.height, total: resume.total }
    : resume?.scanStart ?? { height: NITO_NETWORKS[network].orchardActivationHeight - 1, total: 0 };
  const byAction = total > scanStart.total;
  const units = byAction ? total - scanStart.total : height - scanStart.height;
  let lastPercent = -1;
  function report(processed: number, throughHeight: number) {
    if (!onProgress || signal.aborted) return;
    const completed = byAction ? processed - scanStart.total : throughHeight - scanStart.height;
    // The final anchor and pending transactions still have to be checked.
    const percent = Math.min(99, Math.floor(completed * 100 / units));
    if (percent > lastPercent) {
      lastPercent = percent;
      onProgress(percent);
    }
  }
  report(resume?.total ?? 0, resume?.height ?? scanStart.height);
  let reset = !resume;
  let origins = resume?.origins ?? new Map<number, Origin>();
  let includedTxids = resume?.includedTxids ?? new Set<string>();
  let batchSize = 32;
  const stop = new AbortController();
  const pages = verifiedPages(client, AbortSignal.any([signal, stop.signal]), network, state, resume);
  // A lookahead failure must neither discard the current verified page nor
  // become an unhandled rejection if its worker fails or the caller cancels.
  const readPage = () => pages.next().catch((error: unknown) => ({ error }));
  try {
    let pending = readPage();
    for (;;) {
      const page = await pending;
      signal.throwIfAborted();
      if ('error' in page) throw page.error;
      if (page.done) return invalid();
      checkCurrentTip(client, height, tip);
      const { actions, heights, txids, pageCount, checkpoint } = page.value;
      const done = checkpoint.height === height;
      const firstPosition = checkpoint.total - pageCount;
      // Exactly one public page ahead, sized from the actual previous frame.
      if (!done) pending = readPage();
      // Empty continuations preserve the already checked tree. The first
      // page must initialize it and the final one must still return a summary.
      if (!reset && !done && !pageCount) {
        cache.checkpoint = { ...checkpoint, origins, includedTxids, scanStart };
        cache.complete = undefined;
        report(checkpoint.total, checkpoint.height);
        continue;
      }

      // Finish this verified page once the reader starts mutating it. A refreshed tip can
      // then resume at its checkpoint even if a newer sync interrupted the caller.
      cache.checkpoint = undefined;
      cache.complete = undefined;
      let result: OrchardScanResult | null = null;
      let offset = 0;
      do {
        // A transfer detaches the dispatched buffer. Use record counts for
        // response validation, progress and scheduling after this point.
        const length = Math.min(batchSize, pageCount - offset);
        const last = offset + length === pageCount;
        const chunk = length === pageCount ? actions
          : actions.slice(offset * SCAN_ACTION_BYTES, (offset + length) * SCAN_ACTION_BYTES);
        const started = performance.now();
        const response = await scan({ start: firstPosition + offset, reset, actions: chunk,
          expectedRoot: last ? checkpoint.expectedRoot : undefined, summarize: done && last });
        const elapsed = Math.max(1, performance.now() - started);
        if (length > 0 && (length === batchSize || elapsed > TARGET_WORKER_BATCH_MS)) {
          batchSize = Math.max(1, Math.min(MAX_ACTIONS_PER_BATCH, batchSize * 2,
            Math.floor(TARGET_WORKER_BATCH_MS * length / elapsed)));
        }
        reset = false;
        for (const position of response.related) {
          const index = position - firstPosition;
          if (!Number.isSafeInteger(position) || index < offset || index >= offset + length) invalid();
          if (origins === resume?.origins) {
            // A retained balance snapshot must not acquire later receipts.
            origins = new Map(origins);
            includedTxids = new Set(includedTxids);
          }
          const origin = { txid: bytesToHex(txids.subarray(index * 32, (index + 1) * 32)), height: heights[index] };
          origins.set(position, origin);
          includedTxids.add(origin.txid);
        }
        result = response.result;
        if (Boolean(result) !== (done && last)) invalid();
        offset += length;
        report(firstPosition + offset, checkpoint.height);
      } while (offset < pageCount);
      cache.checkpoint = { ...checkpoint, origins, includedTxids, scanStart, result: result ?? undefined };
      signal.throwIfAborted();
      if (result) {
        await assertOrchardAnchor(client, height, tip, signal);
        signal.throwIfAborted();
        checkCurrentTip(client, height, tip);
        cache.complete = { ...cache.checkpoint, result };
        cache.checkpoint = cache.complete;
        if (local) {
          await local.saveOrchard(cache.complete, true);
          signal.throwIfAborted();
          checkCurrentTip(client, height, tip);
        }
        return cache.complete;
      }
      if (local && pageCount) await local.saveOrchard(cache.checkpoint, false);
    }
  } finally {
    stop.abort();
  }
}
