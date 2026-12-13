import { describe, expect, it, vi } from 'vitest';
import { OrchardMempoolView } from './orchardMempool';

const tip = 'ab'.repeat(32);
const a = '11'.repeat(16);
const b = '22'.repeat(16);
const c = '33'.repeat(16);
const tx = '12'.repeat(32);
const other = '34'.repeat(32);
const payload = btoa(String.fromCharCode(...new Uint8Array(148)));
const page = (revision: string, rows: unknown[], next: number | null = null) =>
  ({ revision, rows, next, latest: revision, tip, sample: 1 });

describe('Orchard mempool pages', () => {
  it('keeps one local scan across reconnects and applies a replacement and an eviction', async () => {
    let cursor = a;
    const request = vi.fn().mockResolvedValueOnce(page(a, [[tx, payload]]))
      .mockResolvedValueOnce(page(b, [[tx, null]], 1))
      .mockResolvedValueOnce(page(b, [[other, payload]]))
      .mockResolvedValueOnce(page(c, [[other, null]]));
    const client = { request, orchardMempoolRevision: async () => cursor };
    const scan = vi.fn().mockResolvedValue([{ index: 0, valueSats: '42' }]);
    const signal = new AbortController().signal;
    const view = new OrchardMempoolView();
    const update = () => view.update(client, tip, scan, signal);
    const initial = await update();
    expect(initial?.get(tx)?.notes).toEqual([{ txid: tx, actionIndex: 0, valueSats: BigInt(42) }]);
    expect(await update()).toBe(initial);
    cursor = b;
    expect([...(await update())!.keys()]).toEqual([other]);
    expect(initial?.has(tx)).toBe(true);
    expect(request.mock.calls[2]?.[1]).toEqual([a, b, 1]);
    cursor = c;
    expect((await update())!.size).toBe(0);
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it('keeps distinct receipts and their transaction-local action indices within a page', async () => {
    const threeActions = btoa(String.fromCharCode(...new Uint8Array(3 * 148)));
    const request = vi.fn().mockResolvedValue(page(a, [[tx, payload], [other, threeActions]]));
    const scan = async () => [
      { index: 0, valueSats: '15' }, { index: 1, valueSats: '22' },
      { index: 2, valueSats: '0' }, { index: 3, valueSats: '33' },
    ];
    const result = await new OrchardMempoolView().update({ request, orchardMempoolRevision: async () => a },
      tip, scan, new AbortController().signal);
    expect(result?.get(tx)?.notes).toEqual([{ txid: tx, actionIndex: 0, valueSats: BigInt(15) }]);
    expect(result?.get(other)?.notes).toEqual([
      { txid: other, actionIndex: 0, valueSats: BigInt(22) },
      { txid: other, actionIndex: 2, valueSats: BigInt(33) },
    ]);
  });

  it('finishes the pinned snapshot before catching up to the latest revision', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce({ ...page(a, [[tx, payload]], 1), latest: b })
      .mockResolvedValueOnce({ ...page(a, [], null), latest: c })
      .mockResolvedValueOnce({ ...page(b, [[tx, null]]), latest: c })
      .mockResolvedValueOnce(page(c, [[other, payload]]));
    const view = new OrchardMempoolView();
    const result = await view.update({ request, orchardMempoolRevision: async () => a }, tip,
      async () => [{ index: 0, valueSats: '42' }], new AbortController().signal);
    expect(request.mock.calls.map(call => call[1])).toEqual([
      [null, null, 0], [null, a, 1], [a, null, 0], [b, null, 0],
    ]);
    expect([...result!.keys()]).toEqual([other]);
    expect(view.revision).toBe(c);
  });

  it('restarts an expired snapshot and rejects an unindexed branch', async () => {
    const request = vi.fn().mockResolvedValueOnce(page(a, [[tx, payload]], 1))
      .mockRejectedValueOnce(new Error('Orchard mempool cursor expired'))
      .mockResolvedValueOnce(page(b, [[other, payload]]));
    const view = new OrchardMempoolView();
    const value = await view.update({ request, orchardMempoolRevision: async () => a },
      tip, async () => [], new AbortController().signal);
    expect([...value!.keys()]).toEqual([other]);
    request.mockResolvedValueOnce({ ...page(c, [[other, null]]), tip: '00'.repeat(32) });
    expect(await view.update({ request, orchardMempoolRevision: async () => c },
      tip, async () => [], new AbortController().signal)).toBeUndefined();
    expect(value!.has(other)).toBe(true);
  });
});
