import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js';
import { expect, it, vi } from 'vitest';
import { ElectrumRpcError } from './electrum';
import { NITO_NETWORKS } from './nitoNetworks';
import { readOrchardSnapshot, type OrchardBatch, type OrchardScanCursor } from './orchardCompact';

const H = NITO_NETWORKS.mainnet.orchardActivationHeight;
const txid = '11'.repeat(32);
const hash = (header: string) => bytesToHex(sha256(sha256(hexToBytes(header))).reverse());
const header = (height: number) => height.toString(16).padStart(160, '0');
const root = '56'.repeat(32);
const empty = { confirmedSats: '0', notes: [], usedIndices: [] };

const count = ({ actions }: OrchardBatch) => actions.length / 148;
const positions = (batch: OrchardBatch) => Array.from({ length: count(batch) }, (_, i) => batch.start + i);

function fixture(actionsPerBlock: number[] = [], beforeRange?: (start: number, size: number) => void,
  maxSend = Infinity, ownedPosition = 4096) {
  let tip = H + Math.max(1, actionsPerBlock.length - 1);
  let badParent = false;
  const ranges: number[] = [];
  const sizes: number[] = [];
  const rejected: number[] = [];
  const headers = new Map<number, string>();
  const state = () => ({ api_version: 2, network: 'mainnet', genesis_hash: NITO_NETWORKS.mainnet.genesisHash,
    tree: 'orchard', hash: 'sinsemilla', depth: 32, commitment_encoding: 'raw-le', available: true,
    synced: true, daemon_height: tip, activation_height: H, height: tip, block_hash: hash(header(tip)),
    orchard_root: root, action_count: actionsPerBlock.reduce((sum, count) => sum + count, 0) });
  const request = vi.fn().mockImplementation(async (method, params, onResponseLength) => {
    if (method.endsWith('get_state')) return state();
    if (method === 'blockchain.block.header') return headers.get(params[0]) ?? header(params[0]);
    const [start, count, anchor] = params;
    expect(anchor).toBe(state().block_hash);
    ranges.push(start);
    sizes.push(count);
    beforeRange?.(start, count);
    const blocks = [];
    let firstPosition = actionsPerBlock.slice(0, start - H).reduce((sum, n) => sum + n, 0);
    let pageActions = 0;
    for (let height = start; height < start + count && height <= tip; height++) {
      const actionCount = actionsPerBlock[height - H] ?? 0;
      if (blocks.length && pageActions + actionCount > 2000) break;
      blocks.push({ height, block_hash: hash(header(height)), previous_block_hash: badParent ? txid : hash(header(height - 1)),
        actions: Array.from({ length: actionCount }, (_, index) => ({
          height, txid, action_version: 1, commitment_index: firstPosition + index, nullifier: txid, cmx: txid,
          ephemeral_key: txid, compact_ciphertext: 'ab'.repeat(52), tx_position: 1 + Math.floor(index / 50),
          action_position: index % 50, view_tag: 0, anchor: root,
        })), action_count: firstPosition + actionCount, orchard_root: root });
      firstPosition += actionCount;
      pageActions += actionCount;
    }
    const next = start + blocks.length;
    const page = { ...state(), blocks, next_height: next, count: blocks.length, more: next <= tip };
    const length = JSON.stringify({ jsonrpc: '2.0', id: 1, result: page }).length;
    if (length > maxSend) {
      rejected.push(start);
      throw new ElectrumRpcError(`response too large (over ${maxSend.toLocaleString('en-US')} bytes)`, -32600);
    }
    onResponseLength?.(length);
    return page;
  });
  const cursor: OrchardScanCursor = {};
  const worker = vi.fn(async (batch: OrchardBatch) => ({
    related: positions(batch).filter(i => i === ownedPosition),
    result: batch.summarize ? empty : null,
  }));
  return { ranges, sizes, rejected, cursor, worker, request, headers, setTip: (h: number) => { tip = h; }, corrupt: () => { badParent = true; },
    scan: (signal = new AbortController().signal, onProgress?: (percent: number) => void) =>
      readOrchardSnapshot({ request }, signal, cursor, 'mainnet', worker, onProgress) };
}

function archivedPoint(height: number, total: number) {
  return { height, tip: hash(header(height)), expectedRoot: root, total, result: empty,
    origins: new Map(), includedTxids: new Set<string>() };
}

it('reuses a verified encrypted checkpoint only after checking the live index and header', async () => {
  const f = fixture([1, 2]);
  const point = archivedPoint(H + 1, 3);
  const local = {
    checkpoints: vi.fn(async () => [point]),
    restore: vi.fn(async () => point),
    saveOrchard: vi.fn(async () => {}),
  };
  const read = () => readOrchardSnapshot({ request: f.request }, new AbortController().signal, {},
    'mainnet', f.worker, undefined, local);
  expect(await read()).toBe(point);
  expect(f.request.mock.calls.map(([method]) => method)).toEqual([
    'blockchain.nito.private.v2.get_state', 'blockchain.block.header',
  ]);
  expect(f.worker).not.toHaveBeenCalled();
  expect(f.ranges).toEqual([]);
  f.setTip(H + 5);
  expect(await read()).toMatchObject({ height: H + 5, total: 3 });
  expect(f.ranges).toEqual([]);
  expect(local.saveOrchard).toHaveBeenCalledWith(expect.objectContaining({ height: H + 5 }), true);
});

it('skips forked or invalid anchors and requests only the missing suffix of a surviving one', async () => {
  const f = fixture([1, 2, 1, 1]);
  const recent = archivedPoint(H + 2, 4);
  const survivor = archivedPoint(H + 1, 3);
  const local = {
    checkpoints: async () => [{ ...archivedPoint(H + 3, 5), expectedRoot: txid }, recent, survivor],
    restore: vi.fn(async () => survivor),
    saveOrchard: vi.fn(async () => {}),
  };
  f.headers.set(H + 2, header(21));
  const result = await readOrchardSnapshot({ request: f.request }, new AbortController().signal, {},
    'mainnet', f.worker, undefined, local);
  expect(local.restore.mock.calls).toEqual([[survivor.tip]]);
  expect(f.ranges).toEqual([H + 2]);
  expect(f.worker.mock.calls[0][0]).toMatchObject({ reset: false, start: 3 });
  expect(result.total).toBe(5);
  expect(local.saveOrchard).toHaveBeenCalledWith(result, true);
});

it('rescans from activation if the local frontier cannot be authenticated', async () => {
  const f = fixture([1, 2, 1]);
  const local = {
    checkpoints: async () => [archivedPoint(H + 1, 3)],
    restore: vi.fn(async () => undefined),
    saveOrchard: vi.fn(async () => {}),
  };
  await readOrchardSnapshot({ request: f.request }, new AbortController().signal, {},
    'mainnet', f.worker, undefined, local);
  expect(f.ranges).toEqual([H]);
  expect(f.worker.mock.calls[0][0]).toMatchObject({ reset: true, start: 0 });
});

// Simulate a v3 server with a small page budget, independently of v2 sizing.
function packedFixture(edit?: (page: { last_header: string; blocks: { actions: string }[] }) => void) {
  const f = fixture([0, 300, 41, 0], undefined, Infinity, 301);
  const request = vi.fn(async (method: string, params: unknown[] = []) => {
    if (method !== 'blockchain.nito.private.v3.get_compact_range') return f.request(method, params);
    const [start, count, tip] = params;
    const page = await f.request('blockchain.nito.private.v2.get_compact_range', [start, Math.min(Number(count), 2), tip]);
    page.api_version = 3;
    page.start_height = start;
    page.last_header = header(page.next_height - 1);
    for (const block of page.blocks) {
      const actions = block.actions.map((action: { commitment_index: number }) => {
        const index = Buffer.alloc(4);
        index.writeUInt32LE(action.commitment_index);
        return Buffer.concat([Buffer.of(1), index, Buffer.from(txid, 'hex'), Buffer.alloc(32, 2),
          Buffer.alloc(32, 3), Buffer.alloc(32, 4), Buffer.alloc(52, 5)]);
      });
      block.actions = Buffer.concat(actions).toString('base64');
    }
    edit?.(page);
    return page;
  });
  return { ...f, transport: request, run: () => readOrchardSnapshot(
    { orchardCompactV3: true, request }, new AbortController().signal, f.cursor, 'mainnet', f.worker) };
}

it('scans all packed actions, including empty blocks, with independent boundary checks', async () => {
  const f = packedFixture();
  const snap = await f.run();
  expect(snap.total).toBe(341);
  expect(snap.origins.get(301)).toEqual({ txid, height: H + 2 });
  const records = Buffer.concat(f.worker.mock.calls.map(([batch]) => batch.actions));
  expect(records.length).toBe(341 * 148);
  expect(records.subarray(301 * 148, 302 * 148)).toEqual(Buffer.concat([
    Buffer.alloc(32, 2), Buffer.alloc(32, 3), Buffer.alloc(32, 4), Buffer.alloc(52, 5),
  ]));
  expect(f.transport.mock.calls.filter(([m]) => m === 'blockchain.block.header')
    .map(([, p]) => p?.[0])).toEqual([H + 3, H - 1, H + 3]);
  expect(f.transport.mock.calls.filter(([m]) => m.includes('.v3.')).map(([, p]) => p?.[1])).toEqual([4, 2]);
});

it('transfers disjoint buffers and keeps metadata, progress and offsets after detachment', async () => {
  const f = packedFixture(page => {
    for (const block of page.blocks) {
      const bytes = Buffer.from(block.actions, 'base64');
      for (let offset = 0; offset < bytes.length; offset += 185) {
        const position = bytes.readUInt32LE(offset + 1);
        bytes.writeUInt32LE(position, offset + 5); // txid
        bytes.writeUInt32LE(position, offset + 37); // nullifier
      }
      block.actions = bytes.toString('base64');
    }
  });
  const progress: number[] = [];
  let processed = 0;
  f.worker.mockImplementation(async batch => {
    expect(batch.start).toBe(processed);
    expect(batch.actions.buffer.byteLength).toBe(batch.actions.byteLength);
    const received = structuredClone(batch.actions, { transfer: [batch.actions.buffer] });
    expect(batch.actions.byteLength).toBe(0);
    const view = new DataView(received.buffer);
    for (let offset = 0; offset < received.length; offset += 148) {
      expect(view.getUint32(offset, true)).toBe(processed++);
    }
    return { related: [processed - 1], result: batch.summarize ? empty : null };
  });
  const snap = await readOrchardSnapshot({ orchardCompactV3: true, request: f.transport },
    new AbortController().signal, f.cursor, 'mainnet', f.worker, p => progress.push(p));
  expect(processed).toBe(341);
  expect(progress.at(-1)).toBe(99);
  expect(snap.origins.get(299)).toEqual({ txid: '2b010000' + '11'.repeat(28), height: H + 1 });
  expect(snap.origins.get(340)).toEqual({ txid: '54010000' + '11'.repeat(28), height: H + 2 });
});

it('rejects a worker position outside the transferred batch even within the same page', async () => {
  const f = packedFixture();
  f.worker.mockImplementationOnce(async ({ actions }) => {
    structuredClone(actions, { transfer: [actions.buffer] });
    return { related: [32], result: null };
  });
  await expect(f.run()).rejects.toThrow('Inconsistent Orchard index');
  expect(f.cursor.checkpoint).toBeUndefined();
});

it('converts v2 records to the same 148-byte worker layout', async () => {
  const f = fixture([1, 0], undefined, Infinity, 0);
  const snap = await f.scan();
  expect(snap.origins.get(0)).toEqual({ txid, height: H });
  const action = f.worker.mock.calls[0]![0].actions;
  expect(bytesToHex(action)).toBe(txid.repeat(3) + 'ab'.repeat(52));
});

it('rejects a payload on a block whose cumulative count has not changed', async () => {
  const f = packedFixture(page => { page.blocks[0]!.actions = 'AA=='; });
  await expect(f.run()).rejects.toThrow('Inconsistent Orchard index');
  expect(f.worker).not.toHaveBeenCalled();
});

it('rejects nonzero Base64 padding bits even when the decoded bytes are identical', async () => {
  const f = packedFixture(page => {
    const first = page.blocks[0]!;
    if (!first.actions) return;
    // The final byte is 0x05. A permissive decoder accepts both BQ== and BR==.
    expect(first.actions.endsWith('BQ==')).toBe(true);
    first.actions = first.actions.slice(0, -3) + 'R==';
  });
  await expect(f.run()).rejects.toThrow('Inconsistent Orchard index');
  expect(f.cursor.checkpoint?.height).toBe(H + 1);
  expect(f.cursor.complete).toBeUndefined();
});

it.each(['truncated', 'noncanonical', 'index', 'version', 'header'] as const)(
  'rejects a %s defect in v3 before the worker runs and never downgrades bad data', async fault => {
    const f = packedFixture(page => {
      if (fault === 'header') page.last_header = header(H);
      else {
        const block = page.blocks[1]!;
        if (fault === 'truncated') block.actions = block.actions.slice(4);
        else if (fault === 'noncanonical') block.actions = ' ' + block.actions.slice(1);
        else {
          const bytes = Buffer.from(block.actions, 'base64');
          bytes[fault === 'index' ? 1 : 0] = 2;
          block.actions = bytes.toString('base64');
        }
      }
    });
    await expect(f.run()).rejects.toThrow(/Orchard/);
    expect(f.worker).not.toHaveBeenCalled();
    expect(f.cursor.complete).toBeUndefined();
    expect(f.transport.mock.calls.some(([m]) => m.endsWith('v2.get_compact_range'))).toBe(false);
  });

it('retries the same range using v2 only on method not found', async () => {
  const f = fixture([0, 1]);
  const request = vi.fn(async (method: string, params?: unknown[]) => {
    if (method.includes('.v3.')) throw new ElectrumRpcError('Method not found', -32601);
    return f.request(method, params);
  });
  const snap = await readOrchardSnapshot({ orchardCompactV3: true, request },
    new AbortController().signal, f.cursor, 'mainnet', f.worker);
  expect(snap.total).toBe(1);
  expect(request.mock.calls.filter(([m]) => m.endsWith('get_compact_range')).map(([, p]) => p?.[0])).toEqual([H, H]);
});

it('opens at H+1, includes H, and verifies the parent immediately preceding activation', async () => {
  const f = fixture();
  f.setTip(H);
  await expect(f.scan()).rejects.toThrow('Inconsistent Orchard index');
  expect(f.ranges).toEqual([]);
  f.setTip(H + 1);
  expect(await f.scan()).toMatchObject({ tip: hash(header(H + 1)), total: 0 });
  expect(f.ranges).toEqual([H]);
  f.cursor.complete = f.cursor.checkpoint = undefined;
  f.corrupt();
  await expect(f.scan()).rejects.toThrow('Inconsistent Orchard index');
});

it('reports completed action batches once per percentage and stays silent on a cache hit', async () => {
  const f = fixture(Array<number>(32).fill(128));
  const progress: number[] = [];
  const snapshot = await f.scan(undefined, percent => progress.push(percent));
  const completed = f.worker.mock.calls.map(([batch]) => batch.start + count(batch));
  expect(completed[0]).toBe(32);
  expect(progress).toEqual([...new Set([0, ...completed.map(n => Math.min(99, Math.floor(n * 100 / 4096)))])]);
  expect(progress.at(-1)).toBe(99);
  const cached = vi.fn();
  expect(await f.scan(undefined, cached)).toBe(snapshot);
  expect(cached).not.toHaveBeenCalled();
});

it('measures an incremental scan against only the newly added actions', async () => {
  const counts = [100, 100];
  const f = fixture(counts);
  await f.scan();
  counts.push(64);
  f.setTip(H + 2);
  const progress: number[] = [];
  expect((await f.scan(undefined, percent => progress.push(percent))).total).toBe(264);
  expect(progress).toEqual([0, 50, 99]);
});

it('retains the incremental scan baseline when an in-flight page finishes after cancellation', async () => {
  const counts = [100, 100];
  const f = fixture(counts);
  await f.scan();
  counts.push(...Array<number>(9).fill(139));
  f.setTip(H + 10);
  const stop = new AbortController();
  f.worker.mockImplementationOnce(async () => {
    stop.abort(new Error('interrupted'));
    return { related: [], result: null };
  });
  await expect(f.scan(stop.signal)).rejects.toThrow('interrupted');
  const progress: number[] = [];
  await f.scan(undefined, percent => progress.push(percent));
  expect(progress[0]).toBe(33);
  expect(progress.at(-1)).toBe(99);
});

it('streams more than 4096 actions and advances a verified balance across empty blocks without rereading pages', async () => {
  const f = fixture([1500, 1500, 1097]);
  const first = await f.scan();
  expect(first.origins.size).toBe(1);
  expect(first.origins.get(4096)).toEqual({ txid, height: H + 2 });
  const batches = f.worker.mock.calls.map(([batch]) => batch);
  expect(batches[0]?.reset).toBe(true);
  expect(Math.max(...batches.map(b => count(b)))).toBeLessThanOrEqual(512);
  expect(batches.reduce((n, b) => n + count(b), 0)).toBe(4097);
  expect(await f.scan()).toBe(first);
  f.request.mockClear();
  f.setTip(H + 3);
  const advanced = await f.scan();
  expect(advanced).toMatchObject({ height: H + 3, tip: hash(header(H + 3)), total: 4097, expectedRoot: root });
  expect(advanced.result).toBe(first.result);
  expect(advanced.origins).toBe(first.origins);
  expect(first.height).toBe(H + 2);
  expect(f.cursor.checkpoint).toBe(advanced);
  expect(f.cursor.complete).toBe(advanced);
  expect(f.ranges).toEqual([H, H + 1, H + 2]);
  expect(f.worker).toHaveBeenCalledTimes(batches.length);
  expect(f.request.mock.calls).toEqual([
    ['blockchain.nito.private.v2.get_state'],
    ['blockchain.block.header', [H + 3]],
    ['blockchain.block.header', [H + 2]],
    ['blockchain.block.header', [H + 3]],
  ]);
});

it('reads a sparse 623-block history in one range and caps subsequent ranges at 1000 blocks', async () => {
  const counts = [1];
  const f = fixture(counts);
  f.setTip(H + 622);
  expect((await f.scan()).total).toBe(1);
  expect(f.sizes).toEqual([623]);
  counts[1625] = 1;
  f.setTip(H + 1_625);
  expect((await f.scan()).height).toBe(H + 1_625);
  expect(f.sizes).toEqual([623, 1000, 3]);
  expect(f.worker.mock.lastCall?.[0]).toMatchObject({ reset: false, start: 1, expectedRoot: root });
});

it('does not skip unchanged totals after a fork replaces the previous tip', async () => {
  const f = fixture([1, 1]);
  await f.scan();
  f.headers.set(H + 1, header(H + 50));
  f.setTip(H + 2);
  expect((await f.scan()).height).toBe(H + 2);
  expect(f.ranges).toEqual([H, H]);
  expect(f.worker.mock.lastCall?.[0]).toMatchObject({ reset: true, start: 0 });
});

it('cannot advance an unchanged count if the new tip reports a different tree root', async () => {
  const f = fixture([1, 1]);
  const old = await f.scan();
  f.setTip(H + 2);
  const normal = f.request.getMockImplementation()!;
  f.request.mockImplementationOnce(async method => ({ ...await normal(method), orchard_root: txid }));
  await expect(f.scan()).rejects.toThrow('Inconsistent Orchard index');
  expect(f.cursor.complete).toBe(old);
  expect(f.ranges).toEqual([H, H + 2]);
});

it('rejects a changed final anchor on an empty extension and retains the old complete balance', async () => {
  const f = fixture([1, 1]);
  const old = await f.scan();
  f.setTip(H + 2);
  const normal = f.request.getMockImplementation()!;
  f.request.mockImplementationOnce(normal).mockImplementationOnce(normal).mockImplementationOnce(normal)
    .mockResolvedValueOnce(header(H + 50));
  await expect(f.scan()).rejects.toThrow('anchor no longer matches');
  expect(f.cursor.complete).toBe(old);
  expect(f.cursor.checkpoint).toBe(old);
  expect(f.ranges).toEqual([H]);
});

it('invalidates an existing balance before a worker mutation and resets the tree after a partial failure', async () => {
  const counts = [1, 1];
  const f = fixture(counts);
  const previous = await f.scan();
  counts.push(139, 139);
  f.setTip(H + 3);
  f.worker.mockImplementationOnce(async (batch) => {
    expect(batch).toMatchObject({ start: 2, reset: false });
    expect(f.cursor.checkpoint).toBeUndefined();
    expect(f.cursor.complete).toBeUndefined();
    return { related: [2], result: null };
  }).mockRejectedValueOnce(new Error('worker aborted'));
  await expect(f.scan()).rejects.toThrow('worker aborted');
  expect(f.cursor.checkpoint).toBeUndefined();
  expect(f.cursor.complete).toBeUndefined();
  expect(previous.origins.size).toBe(0);
  expect(previous.includedTxids.size).toBe(0);
  f.worker.mockClear();
  expect((await f.scan()).total).toBe(280);
  expect(f.worker.mock.calls[0]?.[0]).toMatchObject({ reset: true, start: 0 });
});

it('resumes at the actual next height after an action-limited short page', async () => {
  const f = fixture([1000, 1000, 10]);
  f.setTip(H + 700);
  expect((await f.scan()).total).toBe(2010);
  expect(f.sizes[0]).toBeGreaterThan(2);
  expect(f.ranges.slice(0, 3)).toEqual([H, H + 2, H + 3]);
  expect(f.sizes[1]).toBe(1);
});

it('uses measured compact frame sizes for a moderately active history', async () => {
  const f = fixture(Array<number>(623).fill(5), undefined, 350_000);
  expect((await f.scan()).total).toBe(3115);
  expect(f.rejected).toEqual([]);
  expect(f.ranges.length).toBeLessThanOrEqual(7);
});

it('shortens local worker batches on a slower device without rereading the range', async () => {
  const f = fixture([139, 139]);
  let time = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => time);
  try {
    f.worker.mockImplementation(async batch => {
      time += count(batch) * 100;
      return { related: [], result: batch.summarize ? empty : null };
    });
    expect((await f.scan()).total).toBe(278);
    const sizes = f.worker.mock.calls.map(([batch]) => count(batch));
    expect(sizes.slice(0, 2)).toEqual([32, 5]);
    expect(Math.max(...sizes.slice(1))).toBe(5);
    expect(f.ranges).toEqual([H]);
  } finally {
    clock.mockRestore();
  }
});

it('recovers the last action of a dense cluster after size refusals and expands over the empty tail', async () => {
  const counts = [...Array<number>(120).fill(0), ...Array<number>(5).fill(139), ...Array<number>(500).fill(0)];
  const f = fixture(counts, undefined, 350_000, 694);
  const snapshot = await f.scan();
  expect(f.rejected.length).toBeGreaterThan(0);
  expect(f.rejected.length).toBeLessThanOrEqual(Math.ceil(Math.log2(f.sizes[0]!)));
  expect(snapshot.total).toBe(695);
  expect(snapshot.origins.get(694)).toEqual({ txid, height: H + 124 });
  expect(f.worker.mock.calls.flatMap(([b]) => positions(b)))
    .toEqual(Array.from({ length: 695 }, (_, i) => i));
  expect(f.sizes.at(-1)).toBeGreaterThan(250);
});

it('learns a smaller range after a server size rejection and keeps it for this scan', async () => {
  const f = fixture([], (_start, size) => {
    if (size > 250) throw new ElectrumRpcError('response too large (over 350,000 bytes', -32600);
  });
  f.setTip(H + 999);
  const progress: number[] = [];
  expect((await f.scan(undefined, percent => progress.push(percent))).height).toBe(H + 999);
  expect(progress).toEqual([0, 25, 50, 75, 99]);
  expect(f.sizes).toEqual([1000, 500, 250, 250, 250, 250]);
  expect(f.ranges).toEqual([H, H, H, H + 250, H + 500, H + 750]);
});

it('never repeats an oversized one-block request or retries a stale tip at a smaller size', async () => {
  const f = fixture([], () => { throw new ElectrumRpcError('response too large (over 350,000 bytes', -32600); });
  await expect(f.scan()).rejects.toThrow('response too large');
  expect(f.sizes).toEqual([2, 1]);
  expect(f.cursor.complete).toBeUndefined();
  expect(f.worker).not.toHaveBeenCalled();
  const stale = fixture([], () => { throw new ElectrumRpcError('stale tip', 1); });
  await expect(stale.scan()).rejects.toThrow('stale tip');
  expect(stale.sizes).toEqual([2]);
});

it('retains the last verified checkpoint when one block cannot be served and retries the missing block', async () => {
  let unavailable = true;
  const f = fixture([139, 139, 139], (start, size) => {
    if (unavailable && (size > 1 || start === H + 1)) {
      throw new ElectrumRpcError('response too large (over 350,000 bytes)', -32600);
    }
  }, 350_000, 416);
  await expect(f.scan()).rejects.toThrow('response too large');
  expect(f.cursor.checkpoint).toMatchObject({ height: H, total: 139 });
  expect(f.cursor.complete).toBeUndefined();
  const attempts = f.ranges.length;
  unavailable = false;
  const completed = await f.scan();
  expect(f.ranges[attempts]).toBe(H + 1);
  expect(completed.origins.get(416)).toEqual({ txid, height: H + 2 });
  expect(f.worker.mock.calls.flatMap(([b]) => positions(b)))
    .toEqual(Array.from({ length: 417 }, (_, i) => i));
});

it('resumes a dense cold scan at its verified checkpoint when a new tip supersedes the request', async () => {
  let advanced = false;
  const f = fixture(Array<number>(10).fill(139), start => {
    if (start > H && !advanced) {
      advanced = true;
      f.setTip(H + 10);
      throw new ElectrumRpcError('stale tip', 1);
    }
  }, 350_000, 1389);
  await expect(f.scan()).rejects.toThrow('stale tip');
  const lastHeight = f.cursor.checkpoint!.height;
  const attempts = f.ranges.length;
  const snapshot = await f.scan();
  expect(f.ranges[attempts]).toBe(lastHeight + 1);
  expect(snapshot.origins.get(1389)).toEqual({ txid, height: H + 9 });
  expect(f.worker.mock.calls.flatMap(([b]) => positions(b)))
    .toEqual(Array.from({ length: 1390 }, (_, i) => i));
});

it('rejects a reply above the protocol action cap before handing any actions to the worker', async () => {
  const f = fixture([2001]);
  await expect(f.scan()).rejects.toThrow('Inconsistent Orchard index');
  expect(f.worker).not.toHaveBeenCalled();
});

it('overlaps only the next public range and its anchor with a slow worker', async () => {
  const f = fixture(Array<number>(9).fill(139), undefined, 350_000, 1250);
  const hold = Promise.withResolvers<void>();
  f.worker.mockImplementationOnce(async () => {
    await hold.promise;
    return { related: [], result: null };
  });
  const progress: number[] = [];
  const reading = f.scan(undefined, percent => progress.push(percent));
  try {
    await vi.waitFor(() => expect(f.request).toHaveBeenCalledWith('blockchain.block.header', [H + 5]));
    expect(f.ranges).toEqual([H, H + 3]);
    expect(f.worker).toHaveBeenCalledTimes(1);
    expect(progress).toEqual([0]);
    expect(f.cursor.checkpoint).toBeUndefined();
  } finally {
    hold.resolve();
  }
  const snapshot = await reading;
  expect(progress.at(-1)).toBe(99);
  expect(snapshot.origins.get(1250)).toEqual({ txid, height: H + 8 });
  expect(f.ranges).toEqual([H, H + 3, H + 6]);
  expect(f.worker.mock.calls.flatMap(([b]) => positions(b)))
    .toEqual(Array.from({ length: 1251 }, (_, i) => i));
  for (const [method, params] of f.request.mock.calls) {
    if (method === 'blockchain.nito.private.v2.get_state') expect(params).toBeUndefined();
    else if (method === 'blockchain.block.header') expect(params).toEqual([expect.any(Number)]);
    else {
      expect(method).toBe('blockchain.nito.private.v2.get_compact_range');
      expect(params).toEqual([expect.any(Number), 3, hash(header(H + 8))]);
    }
  }
});

it('keeps only the completed page on cancellation and resumes without lost or duplicated actions', async () => {
  const f = fixture(Array<number>(9).fill(139), undefined, 350_000, 1250);
  const stop = new AbortController();
  f.worker.mockImplementationOnce(async () => {
    stop.abort(new Error('cancelled'));
    return { related: [], result: null };
  });
  const interrupted: number[] = [];
  await expect(f.scan(stop.signal, percent => interrupted.push(percent))).rejects.toThrow('cancelled');
  expect(interrupted).toEqual([0]);
  expect(f.ranges).toEqual([H, H + 3]);
  expect(f.cursor.checkpoint).toMatchObject({ height: H + 2, total: 417 });
  expect(f.cursor.complete).toBeUndefined();
  const resumed: number[] = [];
  const snapshot = await f.scan(undefined, percent => resumed.push(percent));
  expect(resumed[0]).toBe(33);
  expect(resumed.at(-1)).toBe(99);
  expect(f.ranges).toEqual([H, H + 3, H + 3, H + 6]);
  expect(snapshot.origins.get(1250)).toEqual({ txid, height: H + 8 });
  expect(f.worker.mock.calls.flatMap(([b]) => positions(b)))
    .toEqual(Array.from({ length: 1251 }, (_, i) => i));
});

it('discards a failed lookahead when the worker fails and never advances the checkpoint', async () => {
  const f = fixture(Array<number>(9).fill(139), start => {
    if (start > H) throw new ElectrumRpcError('stale tip', 1);
  });
  f.worker.mockRejectedValueOnce(new Error('bad worker root'));
  const progress: number[] = [];
  await expect(f.scan(undefined, percent => progress.push(percent))).rejects.toThrow('bad worker root');
  expect(progress).toEqual([0]);
  expect(f.ranges).toEqual([H, H + 3]);
  expect(f.worker).toHaveBeenCalledTimes(1);
  expect(f.cursor.checkpoint).toBeUndefined();
  expect(f.cursor.complete).toBeUndefined();
});

it('revalidates a finished scan interrupted before the final anchor without downloading it again', async () => {
  const f = fixture([1, 1]);
  const stop = new AbortController();
  f.worker.mockImplementationOnce(async () => {
    stop.abort(new Error('disconnected'));
    return { related: [1], result: empty };
  });
  await expect(f.scan(stop.signal)).rejects.toThrow('disconnected');
  expect(f.cursor.complete).toBeUndefined();
  f.request.mockClear();
  const recovered = await f.scan();
  expect(f.request.mock.calls.map(([method]) => method)).toEqual([
    'blockchain.nito.private.v2.get_state', 'blockchain.block.header',
  ]);
  expect(recovered.origins.has(1)).toBe(true);
  expect(recovered).toBe(f.cursor.complete);
  expect(f.worker).toHaveBeenCalledTimes(1);
  expect(f.ranges).toEqual([H]);
});

it('rejects a reorg during the final worker batch before publishing a balance', async () => {
  const f = fixture([1, 1]);
  const progress: number[] = [];
  f.worker.mockImplementationOnce(async () => {
    f.request.mockResolvedValueOnce(header(H + 42));
    return { related: [], result: empty };
  });
  await expect(f.scan(undefined, percent => progress.push(percent))).rejects.toThrow('anchor no longer matches');
  expect(progress).toEqual([0, 99]);
  expect(f.cursor.complete).toBeUndefined();
});

it('skips redundant worker calls on verified empty pages but still verifies every range', async () => {
  const f = fixture([1]);
  f.setTip(H + 3000);
  expect((await f.scan()).height).toBe(H + 3000);
  expect(f.ranges).toEqual([H, H + 1000, H + 2000, H + 3000]);
  for (const height of [H + 999, H + 1999, H + 2999, H + 3000]) {
    expect(f.request).toHaveBeenCalledWith('blockchain.block.header', [height]);
  }
  expect(f.worker).toHaveBeenCalledTimes(2);
  expect(f.worker.mock.lastCall?.[0]).toMatchObject({ reset: false, actions: new Uint8Array(0), summarize: true, expectedRoot: root });
});
