import type { ElectrumHistoryEntry, ElectrumUtxo } from '../network/electrum';
import type { OrchardChainSnapshot } from '../network/orchardCompact';

export type ConfirmedAddress = {
  address: string;
  status: string;
  history: ElectrumHistoryEntry[];
  utxos: ElectrumUtxo[];
};
export type TransparentCheckpoint = {
  height: number;
  tip: string;
  addresses: ConfirmedAddress[];
};
export type OrchardAnchor = Pick<
  OrchardChainSnapshot,
  'height' | 'tip' | 'total' | 'expectedRoot'
>;
export type OrchardCheckpoint = OrchardAnchor &
  Pick<OrchardChainSnapshot, 'origins'>;
export type CacheStatistics = {
  mode: 'off' | 'starting' | 'active' | 'unavailable';
  recovered?: boolean;
  bytes: number;
  updated?: number;
  transparentHeight?: number;
  orchardHeight?: number;
  resumedHeight?: number;
};
export type OpenedCache = {
  transparent?: TransparentCheckpoint;
  anchors: OrchardAnchor[];
  stats: CacheStatistics;
};
export type SyncAccess = {
  sessionId: string;
  instance: string;
};
