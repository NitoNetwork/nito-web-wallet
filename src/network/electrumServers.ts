export type ElectrumServer = Readonly<{
  host: string;
  port: number;
  protocol: 'wss';
  priority: number;
}>;

export const NITO_ELECTRUM_SERVERS: readonly ElectrumServer[] = [
  { host: 'electrum1.nito.network', port: 50005, protocol: 'wss', priority: 1 },
  { host: 'electrum1.nitopool.online', port: 50005, protocol: 'wss', priority: 2 },
] as const;

export const NITO_TESTNET_ELECTRUM_SERVERS: readonly ElectrumServer[] = [
  { host: 'electrum.testnet.nito.network', port: 51005, protocol: 'wss', priority: 1 },
] as const;

export const NITO_ELECTRUM_WSS_ORIGINS = [
  'wss://electrum1.nito.network:50005',
  'wss://electrum1.nitopool.online:50005',
  'wss://electrum.testnet.nito.network:51005',
] as const;
