export type DirtySyncOptions = {
  silent?: boolean;
  refreshAddresses?: readonly string[];
  rescanGap?: boolean;
};

type RequestSync = (options: DirtySyncOptions) => void;

const needsGapScan = (options: DirtySyncOptions) =>
  Boolean(options.rescanGap || !options.refreshAddresses?.length);

const mergeOptions = (
  current: DirtySyncOptions,
  incoming: DirtySyncOptions,
): DirtySyncOptions => ({
  silent: Boolean(current.silent && incoming.silent),
  rescanGap: needsGapScan(current) || needsGapScan(incoming),
  refreshAddresses: [...new Set([
    ...(current.refreshAddresses ?? []), ...(incoming.refreshAddresses ?? []),
  ])],
});

export class DirtySyncQueue {
  private pending: DirtySyncOptions | null = null;

  request(
    options: DirtySyncOptions,
    syncInFlight: boolean,
    requestSync: RequestSync,
  ): 'requested' | 'deferred' {
    if (!syncInFlight) {
      requestSync(options);
      return 'requested';
    }

    this.pending = this.pending ? mergeOptions(this.pending, options) : { ...options };
    return 'deferred';
  }

  flush(syncInFlight: boolean, requestSync: RequestSync): boolean {
    if (syncInFlight || !this.pending) return false;
    const pending = this.pending;
    this.pending = null;
    requestSync(pending);
    return true;
  }

  clear(): void {
    this.pending = null;
  }
}
