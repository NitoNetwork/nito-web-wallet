import type { CryptoWorkerClient } from '../crypto/cryptoWorkerClient';
import type { NitoNetwork } from '../network/nitoNetworks';
import type {
  CacheStatistics,
  OpenedCache,
  OrchardCheckpoint,
  SyncAccess,
  TransparentCheckpoint,
} from './syncCacheTypes';

export class SyncCacheClient {
  private readonly access: SyncAccess;
  private initial?: Promise<OpenedCache | undefined>;
  private stats: CacheStatistics;
  private listeners = new Set<() => void>();
  private anchors: OpenedCache['anchors'] = [];
  private lastSave = 0;
  private nextTotal = 0;
  private stopped = false;

  constructor(
    private readonly worker: Pick<CryptoWorkerClient, 'request'>,
    sessionId: string,
    private readonly network: NitoNetwork,
    private readonly grant: string,
    revision = 0,
  ) {
    this.access = { sessionId, instance: revision + '-' + crypto.randomUUID() };
    this.stats = { mode: grant ? 'starting' : 'off', bytes: 0 };
  }

  getSnapshot = () => this.stats;
  subscribe = (notify: () => void) => {
    this.listeners.add(notify);
    return () => {
      this.listeners.delete(notify);
    };
  };

  private update(stats: CacheStatistics) {
    if (this.stopped) return;
    this.stats = {
      ...stats,
      recovered: this.stats.recovered || stats.recovered,
    };
    for (const listener of this.listeners) listener();
  }

  private unavailable() {
    this.update({ ...this.stats, mode: 'unavailable' });
    this.stopped = true;
  }

  stop() {
    if (this.initial)
      void this.worker
        .request({ type: 'closeSyncCache', ...this.access })
        .catch(() => undefined);
    this.initial = undefined;
    this.anchors = [];
    this.stopped = true;
    this.stats = { mode: 'off', bytes: 0 };
    for (const listener of this.listeners) listener();
  }

  private start() {
    if (!this.grant || this.stopped) return;
    return (this.initial ??= this.worker
      .request({
        type: 'openSyncCache',
        ...this.access,
        network: this.network,
        grant: this.grant,
      })
      .then((opened) => {
        if (this.stopped) return;
        this.anchors = opened.anchors;
        this.update(opened.stats);
        return opened;
      })
      .catch(() => {
        this.unavailable();
        return undefined;
      }));
  }

  async takeTransparent() {
    const opened = await this.start();
    if (!opened || this.stopped) return;
    const block = opened.transparent;
    delete opened.transparent;
    return block;
  }

  async saveTransparent(block: TransparentCheckpoint) {
    if (!(await this.start()) || this.stopped) return;
    try {
      this.update(
        await this.worker.request({
          type: 'saveTransparentCheckpoint',
          ...this.access,
          block,
        }),
      );
    } catch {
      this.unavailable();
    }
  }

  async checkpoints() {
    await this.start();
    return this.stopped ? [] : this.anchors;
  }

  discardAnchors() {
    this.anchors = [];
    this.update({ ...this.stats, recovered: true, resumedHeight: undefined });
  }

  async restore(tip: string) {
    if (this.stopped) return;
    try {
      const { restored, stats } = await this.worker.request({
        type: 'loadOrchardCheckpoint',
        ...this.access,
        tip,
      });
      if (this.stopped) return;
      this.update(stats);
      this.nextTotal = restored.total;
      return restored;
    } catch {
      this.anchors = this.anchors.filter((p) => p.tip !== tip);
      this.update({ ...this.stats, recovered: true });
      return undefined;
    }
  }

  async saveOrchard(
    { height, tip, total, expectedRoot, origins }: OrchardCheckpoint,
    final: boolean,
  ) {
    if (!this.grant || this.stopped) return;
    if (
      !final &&
      this.lastSave &&
      total - this.nextTotal < 8192 &&
      Date.now() - this.lastSave < 15_000
    )
      return;
    if (!(await this.start()) || this.stopped) return;
    try {
      const opened = await this.worker.request({
        type: 'saveOrchardCheckpoint',
        ...this.access,
        point: { height, tip, total, expectedRoot, origins },
      });
      if (this.stopped) return;
      this.anchors = opened.anchors;
      this.lastSave = Date.now();
      this.nextTotal = total;
      this.update(opened.stats);
    } catch {
      this.unavailable();
    }
  }

  async reset() {
    await this.start();
    await this.worker.request({ type: 'resetSyncCache', ...this.access });
    this.stopped = true;
  }
}
