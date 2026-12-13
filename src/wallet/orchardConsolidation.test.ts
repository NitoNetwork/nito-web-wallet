import { describe, expect, it, vi } from 'vitest';
import type { OrchardChainSnapshot } from '../network/orchardCompact';
import { OrchardConsolidation, type OrchardConsolidationReview } from './orchardConsolidation';

const review: OrchardConsolidationReview = {
  before: 12, after: 2, rate: BigInt(2), totalFeeSats: BigInt(44000), directMaxSats: null, laterFeeSats: '0', paymentFeeSats: '0',
  batches: [0, 6].map(first => ({
    positions: Array.from({ length: 6 }, (_, index) => first + index), virtualSize: 11000,
    amountSats: '578000', feeSats: '22000', weight: 34000,
  })),
};
const txids = ['a'.repeat(64), 'b'.repeat(64)];
function snapshot(included: string[] = []) {
  return { includedTxids: new Set(included), origins: new Map(included.map((txid, i) => [i, { txid, height: 101 + i }])),
    result: { notes: Array.from({ length: 12 }, (_, position) => ({ position })) } } as OrchardChainSnapshot;
}
function setup(parallelism: 1 | 2 = 1) {
  const build = vi.fn(async (_review, batch) => {
    const txid = txids[batch.positions[0] / 6];
    return { rawHex: txid + '00', txid, anchorHeight: 100, anchorHash: 'c'.repeat(64) };
  });
  const broadcast = vi.fn(async (_signed: { rawHex: string; txid: string }, signal: AbortSignal) => { signal.throwIfAborted(); });
  const queue = new OrchardConsolidation({
    withPreparation: (_review, _signal, _remaining, prepare) => prepare(parallelism, async batch => () => build(_review, batch)),
    check: () => {},
    withBroadcaster: (_review, _submissions, signal, submit) => submit(signed => broadcast(signed, signal)),
  });
  queue.show(review);
  return { queue, build, broadcast };
}
describe('Orchard consolidation in the unlocked session', () => {
  it('submits disjoint payments without waiting for a block, then observes each inclusion and reorg', async () => {
    const { queue, broadcast } = setup();
    expect(queue.reserved().size).toBe(0);
    await expect(queue.broadcast(review)).rejects.toThrow('ORCHARD_PREPARED_STALE');
    await queue.prepare(review);
    expect(broadcast).not.toHaveBeenCalled();
    expect(queue.getSnapshot()?.batches.map(b => b.status)).toEqual(['signed', 'signed']);
    queue.observe(snapshot(), new Map(), 20, new Set());
    expect(queue.unobservedFees(new Set())).toBe(BigInt(0));
    expect(queue.dismissible()).toBe(true);
    await queue.broadcast(review);
    expect(broadcast).toHaveBeenCalledTimes(2);
    expect(queue.reserved().size).toBe(12);
    const pool = new Map([[txids[1], {}]]);
    queue.observe(snapshot([txids[0]]), pool, 1, new Set());
    expect(queue.getSnapshot()?.batches.map(b => b.status)).toEqual(['confirmed', 'mempool']);
    expect(queue.reserved().size).toBe(6);
    expect(queue.unobservedFees(new Set([txids[0]]), pool)).toBe(BigInt(0));
    queue.observe(snapshot(txids), new Map(), 2, new Set());
    expect(queue.dismissible()).toBe(true);
    queue.observe(snapshot([txids[0]]), undefined, 2, new Set());
    expect(queue.getSnapshot()?.batches[1]).toEqual({ txid: txids[1], status: 'sent' });
    expect(queue.reserved().size).toBe(6);
    queue.observe(snapshot([txids[0]]), pool, 3, new Set());
    expect(queue.dismissible()).toBe(false);
    queue.observe(snapshot(txids), new Map(), 4, new Set());
    queue.dismiss();
    expect(queue.getSnapshot()).toBeUndefined();
  });
  it('retries the same bytes after a lost acknowledgment without proving or sending an accepted batch twice', async () => {
    const { queue, build, broadcast } = setup();
    broadcast.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('lost acknowledgment'));
    await queue.prepare(review);
    await expect(queue.broadcast(review)).rejects.toThrow('lost acknowledgment');
    expect(queue.getSnapshot()?.batches.map(b => b.status)).toEqual(['sent', 'unknown']);
    expect(queue.dismissible()).toBe(false);
    await queue.broadcast(review);
    expect(build).toHaveBeenCalledTimes(2);
    expect(broadcast.mock.calls.map(([s]) => s.txid)).toEqual([txids[0], txids[1], txids[1]]);
    expect(broadcast.mock.calls[2][0]).toBe(broadcast.mock.calls[1][0]);
  });
  it('can cancel all signed transactions before sending, including after a partial proof failure', async () => {
    const { queue, build, broadcast } = setup();
    build.mockImplementationOnce(async () => ({ rawHex: '00', txid: txids[0], anchorHeight: 100, anchorHash: 'c'.repeat(64) }));
    build.mockRejectedValueOnce(new Error('proof failed'));
    await expect(queue.prepare(review)).rejects.toThrow('proof failed');
    expect(queue.getSnapshot()?.batches.map(b => b.status)).toEqual(['signed', 'ready']);
    await expect(queue.broadcast(review)).rejects.toThrow('ORCHARD_PREPARED_STALE');
    await queue.prepare(review);
    expect(build).toHaveBeenCalledTimes(3);
    expect(queue.reserved().size).toBe(12);
    queue.dismiss();
    expect(queue.reserved().size).toBe(0);
    await expect(queue.broadcast(review)).rejects.toThrow('ORCHARD_PREPARED_STALE');
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('limits a large plan to two proofs and one prefetched witness set', async () => {
    const large = { ...review, batches: Array.from({ length: 5 }, (_, index) => ({ ...review.batches[0], positions: [index * 2, index * 2 + 1] })) };
    const read: number[] = [];
    const started: number[] = [];
    const finish: (() => void)[] = [];
    const send = vi.fn();
    const queue = new OrchardConsolidation({
      check: () => {}, withBroadcaster: send,
      withPreparation: (_review, _signal, _remaining, prepare) => prepare(2, async batch => {
        const index = batch.positions[0] / 2;
        read.push(index);
        return async (_slot, report) => {
          started.push(index);
          report('proving', 35);
          await new Promise<void>(done => { finish[index] = done; });
          return { rawHex: '00', txid: index.toString(16).padStart(64, '0'), anchorHeight: 100, anchorHash: 'c'.repeat(64) };
        };
      }),
    });
    queue.show(large);
    const done = queue.prepare(large);
    await vi.waitFor(() => expect(started).toEqual([0, 1]));
    expect(read).toEqual([0, 1, 2]);
    expect(queue.getSnapshot()?.batches[0].proofPercent).toBe(35);
    finish[0](); finish[1]();
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3]));
    expect(read).toEqual([0, 1, 2, 3, 4]);
    finish[2](); finish[3]();
    await vi.waitFor(() => expect(started).toHaveLength(5));
    finish[4](); await done;
    expect(queue.getSnapshot()?.batches.every(b => b.status === 'signed')).toBe(true);
    expect(send).not.toHaveBeenCalled();
  });

  it('retains a successful parallel proof when its peer fails and retries only the missing proof', async () => {
    const { queue, build, broadcast } = setup(2);
    let finish!: () => void;
    build.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve({
      rawHex: '01', txid: txids[0], anchorHeight: 100, anchorHash: 'c'.repeat(64),
    }); })).mockRejectedValueOnce(new Error('proof failed'));
    const preparing = queue.prepare(review);
    await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(2));
    expect(queue.getSnapshot()?.running).toBe('preparing');
    finish();
    await expect(preparing).rejects.toThrow('proof failed');
    expect(queue.getSnapshot()?.batches.map(b => b.status)).toEqual(['signed', 'ready']);
    await queue.prepare(review);
    expect(build).toHaveBeenCalledTimes(3);
    expect(broadcast).not.toHaveBeenCalled();
  });

  it('submits the second transaction while the first acknowledgement is outstanding', async () => {
    const { queue, broadcast } = setup();
    let acknowledge!: () => void;
    broadcast.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve; }));
    await queue.prepare(review);
    const sending = queue.broadcast(review);
    expect(broadcast).toHaveBeenCalledTimes(2);
    await expect(queue.broadcast(review)).rejects.toThrow('ORCHARD_PREPARED_STALE');
    for (const sample of [1, 2, 3]) queue.observe(snapshot(), new Map(), sample, new Set());
    expect(queue.getSnapshot()?.batches[0].status).toBe('broadcasting');
    acknowledge();
    await sending;
    expect(queue.getSnapshot()?.batches[0].status).toBe('sent');
  });

  it('releases a dropped transaction after distinct mempool samples and prevents broadcasting after wallet closure', async () => {
    const { queue, build, broadcast } = setup();
    broadcast.mockRejectedValueOnce(new Error('timeout'));
    await queue.prepare(review);
    await expect(queue.broadcast(review)).rejects.toThrow('timeout');
    expect(queue.getSnapshot()?.batches.map(b => b.status)).toEqual(['unknown', 'sent']);
    for (const sample of [5, 5, 6]) queue.observe(snapshot(), new Map(), sample, new Set());
    expect(queue.dismissible()).toBe(false);
    queue.observe(snapshot(), new Map(), 7, new Set());
    expect(queue.dismissible()).toBe(true);
    queue.dismiss();
    queue.show(review);
    build.mockImplementationOnce(async () => { queue.reset(); return { txid: txids[0], rawHex: '00', anchorHeight: 100, anchorHash: 'c'.repeat(64) }; });
    await expect(queue.prepare(review)).rejects.toThrow();
    expect(queue.getSnapshot()).toBeUndefined();
    expect(broadcast).toHaveBeenCalledTimes(2);
  });
});
