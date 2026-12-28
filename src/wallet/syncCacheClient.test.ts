import { describe, expect, it, vi } from 'vitest';
import type { CryptoWorkerClient } from '../crypto/cryptoWorkerClient';
import type { CryptoWorkerCommand } from '../crypto/workerProtocol';
import { SyncCacheClient } from './syncCacheClient';
import type { OpenedCache } from './syncCacheTypes';

const empty: OpenedCache = { stats: { mode: 'active', bytes: 0 }, anchors: [] };
const point = {
  height: 23,
  total: 32,
  tip: 'ac'.repeat(32),
  expectedRoot: 'aa'.repeat(32),
  origins: new Map(),
};
const transparent = { height: point.height, tip: point.tip, addresses: [] };
function setup(
  handler: (command: CryptoWorkerCommand) => Promise<unknown>,
  grant = 'approved',
) {
  const request = vi.fn(handler);
  const client = new SyncCacheClient(
    { request: request as CryptoWorkerClient['request'] },
    'session',
    'testnet',
    grant,
  );
  return { request, client };
}

describe('wallet sync cache lifecycle', () => {
  it('does not open a worker cache for a declined profile', async () => {
    const { request, client } = setup(async () => empty, '');
    expect(await client.checkpoints()).toEqual([]);
    expect(await client.takeTransparent()).toBeUndefined();
    await client.saveOrchard(point, true);
    await client.saveTransparent(transparent);
    expect(request).not.toHaveBeenCalled();
    expect(client.getSnapshot().mode).toBe('off');
  });

  it('shares one opening between scanners and hands out the transparent block only once', async () => {
    const { request, client } = setup(async () => ({
      ...empty,
      anchors: [point],
      transparent,
    }));
    expect(
      await Promise.all([client.checkpoints(), client.takeTransparent()]),
    ).toEqual([[point], transparent]);
    expect(await client.takeTransparent()).toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'openSyncCache', network: 'testnet' }),
    );
    expect(client.getSnapshot().mode).toBe('active');
  });

  it('cannot reactivate a revoked profile when an earlier open returns late', async () => {
    let finish!: (value: OpenedCache) => void;
    const pending = new Promise<OpenedCache>((resolve) => {
      finish = resolve;
    });
    const { request, client } = setup(async (command) =>
      command.type === 'openSyncCache' ? pending : null,
    );
    const reading = client.takeTransparent();
    client.stop();
    finish({ ...empty, transparent, anchors: [point] });
    expect(await reading).toBeUndefined();
    await client.saveOrchard(point, true);
    expect(await client.checkpoints()).toEqual([]);
    expect(request.mock.calls.map(([cmd]) => cmd.type)).toEqual([
      'openSyncCache',
      'closeSyncCache',
    ]);
    expect(client.getSnapshot().mode).toBe('off');
  });

  it('continues in memory after a quota failure and never publishes another checkpoint', async () => {
    const { request, client } = setup(async (command) => {
      if (command.type === 'openSyncCache') return empty;
      throw new Error('Storage unavailable');
    });
    await client.saveTransparent(transparent);
    expect(client.getSnapshot().mode).toBe('unavailable');
    await client.saveOrchard(point, true);
    expect(await client.checkpoints()).toEqual([]);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('limits intermediate writes while always saving the verified final page', async () => {
    const { request, client } = setup(async () => empty);
    await client.saveOrchard(point, false);
    await client.saveOrchard({ ...point, total: point.total + 1 }, false);
    await client.saveOrchard({ ...point, total: point.total + 8192 }, false);
    await client.saveOrchard({ ...point, total: point.total + 8193 }, true);
    expect(request.mock.calls.map(([cmd]) => cmd.type)).toEqual([
      'openSyncCache',
      'saveOrchardCheckpoint',
      'saveOrchardCheckpoint',
      'saveOrchardCheckpoint',
    ]);
  });
});
