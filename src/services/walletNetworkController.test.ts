import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { instantiateNitoWasmCrypto } from '../crypto/wasmAbi';
import type {
  DerivedAddress,
  SingleKeyAddress,
  WalletSessionSummary,
} from '../crypto/workerProtocol';
import {
  addressToElectrumScripthash,
  encodeWalletAddressForNetwork,
  NitoElectrumClient,
  type ElectrumConnectionState,
} from '../network/electrum';
import { NITO_NETWORKS } from '../network/nitoNetworks';
import type { HdAddressDeriver } from '../wallet/transparentScan';
import {
  WalletNetworkController,
  type WalletElectrumPort,
} from './walletNetworkController';

const SERVER_URL = 'wss://electrum1.nito.network:50005';
const TXID = 'a'.repeat(64);
const REPLACEMENT_TXID = 'c'.repeat(64);
const FUNDING_TXID = 'b'.repeat(64);
const HASH160 = '751e76e8199196d454941c45d1b3a323f1433bd6';
const PUBLIC_KEY = `02${'11'.repeat(32)}`;
const ADDRESSES: SingleKeyAddress[] = [
  {
    scriptType: 'p2pkh',
    address: '1BgGZ9tcN4rm9KBzDn7KprQz87SZ26SAMH',
    publicKeyHex: PUBLIC_KEY,
    publicKeyCompressed: true,
    scriptHex: `76a914${HASH160}88ac`,
  },
  {
    scriptType: 'p2sh-p2wpkh',
    address: '3JvL6Ymt8MVWiCNHC7oWU6nLeHNJKLZGLN',
    publicKeyHex: PUBLIC_KEY,
    publicKeyCompressed: true,
    scriptHex: 'a914bcfeb728b584253d5f3f70bcb780e9ef218a68f487',
    redeemScriptHex: `0014${HASH160}`,
  },
  {
    scriptType: 'p2wpkh',
    address: 'nito1qw508d6qejxtdg4y5r3zarvary0c5xw7kfauqqr',
    publicKeyHex: PUBLIC_KEY,
    publicKeyCompressed: true,
    scriptHex: `0014${HASH160}`,
  },
];
const SESSION: WalletSessionSummary = {
  sessionId: 'opaque-session',
  source: 'single-private-key',
  hd: false,
  compressed: true,
  primaryAddresses: ADDRESSES,
};

class FakeElectrumClient implements WalletElectrumPort {
  connected = false;
  blockHeight = 123;
  readonly currentServerUrl = SERVER_URL;
  balanceCalls = 0;
  historyCalls = 0;
  utxoCalls = 0;
  addressSubscriptionCalls = 0;
  failReads = false;
  broadcasts: string[] = [];
  pendingAddress: string | undefined;
  spentAddress: string | undefined;
  pendingConfirmations = 0;
  pendingTxid = FUNDING_TXID;
  pendingValueSats = 25_000;
  feeTarget: number | undefined;
  private readonly connectionListeners = new Set<
    (state: ElectrumConnectionState) => void
  >();
  private readonly blockListeners = new Set<
    (height: number, previousHeight: number) => void
  >();
  private readonly addressListeners = new Map<
    string,
    Set<(status: string | null, address: string) => void>
  >();

  async connect() {
    this.connected = true;
  }

  async estimateFeeRate(targetBlocks = 1) {
    this.feeTarget = targetBlocks;
    return BigInt(4);
  }

  disconnect() {
    this.connected = false;
  }

  subscribeConnectionState(listener: (state: ElectrumConnectionState) => void) {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  subscribeBlockHeight(
    listener: (height: number, previousHeight: number) => void,
  ) {
    this.blockListeners.add(listener);
    return () => this.blockListeners.delete(listener);
  }

  async subscribeAddressStatus(
    address: string,
    listener: (status: string | null, address: string) => void,
  ) {
    this.addressSubscriptionCalls += 1;
    const listeners = this.addressListeners.get(address) ?? new Set();
    listeners.add(listener);
    this.addressListeners.set(address, listeners);
    return {
      status: this.addressStatus(address),
      unsubscribe: () => listeners.delete(listener),
    };
  }

  async getAddressBalance(address: string) {
    this.balanceCalls += 1;
    if (this.failReads) throw new Error('synthetic read failure');
    if (address === this.pendingAddress) {
      return this.pendingConfirmations > 0
        ? {
            confirmedSats: this.pendingValueSats,
            unconfirmedSats: 0,
            totalSats: this.pendingValueSats,
          }
        : {
            confirmedSats: 0,
            unconfirmedSats: this.pendingValueSats,
            totalSats: this.pendingValueSats,
          };
    }
    return { confirmedSats: 0, unconfirmedSats: 0, totalSats: 0 };
  }

  async getAddressHistory(address: string) {
    this.historyCalls += 1;
    if (this.failReads) throw new Error('synthetic read failure');
    if (address === this.spentAddress) {
      return [{ txid: TXID, height: 100, address }];
    }
    if (address === this.pendingAddress) {
      return [
        {
          txid: this.pendingTxid,
          height: this.pendingConfirmations > 0 ? this.blockHeight - this.pendingConfirmations + 1 : 0,
          address,
        },
      ];
    }
    return [];
  }

  async getAddressUtxos(address: string) {
    this.utxoCalls += 1;
    if (this.failReads) throw new Error('synthetic read failure');
    if (address === this.pendingAddress) {
      return [
        {
          txid: this.pendingTxid,
          vout: 0,
          valueSats: this.pendingValueSats,
          height: this.pendingConfirmations > 0 ? this.blockHeight - this.pendingConfirmations + 1 : 0,
          confirmations: this.pendingConfirmations,
          address,
        },
      ];
    }
    return [];
  }

  async getTransactionHex() {
    return `0100000001${'11'.repeat(32)}000000000100ffffffff0000000000`;
  }

  async broadcastTransaction(_txHex: string, expectedTxid?: string) {
    if (!expectedTxid) throw new Error('expected txid required');
    this.broadcasts.push(expectedTxid);
    return expectedTxid;
  }

  loseConnection() {
    this.connected = false;
    for (const listener of this.connectionListeners) {
      listener({ connected: false, serverUrl: SERVER_URL, reconnected: false });
    }
  }

  advanceBlock(height: number) {
    const previousHeight = this.blockHeight;
    this.blockHeight = height;
    for (const listener of this.blockListeners)
      listener(height, previousHeight);
  }

  trackPending(
    address: string,
    confirmations = 0,
    txid = FUNDING_TXID,
    valueSats = 25_000,
  ) {
    this.pendingAddress = address;
    this.pendingConfirmations = confirmations;
    this.pendingTxid = txid;
    this.pendingValueSats = valueSats;
  }

  private addressStatus(address: string) {
    if (address === this.pendingAddress) return this.pendingTxid;
    if (address === this.spentAddress) return TXID;
    return null;
  }

  notifyAddress(address: string) {
    for (const listener of this.addressListeners.get(address) ?? []) {
      listener(this.addressStatus(address), address);
    }
  }

  restoreConnection() {
    this.connected = true;
    for (const address of this.addressListeners.keys()) this.notifyAddress(address);
    for (const listener of this.connectionListeners) {
      listener({ connected: true, serverUrl: SERVER_URL, reconnected: true });
    }
  }
}

describe('WalletNetworkController encrypted checkpoints', () => {
  const tip = 'aa'.repeat(32);
  const address = ADDRESSES[2]!.address;
  const entry = { address, height: 100, txid: FUNDING_TXID };
  const block = {
    height: 123, tip, addresses: [{ address, status: FUNDING_TXID, history: [entry],
      utxos: [{ ...entry, confirmations: 24, vout: 0, valueSats: 25_000 }] }],
  };

  it('still subscribes, avoids unchanged history reads and honors the next live notification', async () => {
    const client = Object.assign(new FakeElectrumClient(), { tipHash: tip });
    client.trackPending(address, 24);
    const cache = { takeTransparent: async () => block, saveTransparent: vi.fn(async () => {}) };
    const controller = new WalletNetworkController(() => client);
    const state = await controller.start({ wallet: SESSION, cache });
    expect(state.record?.snapshot.balanceSats).toBe(25_000);
    expect(client.addressSubscriptionCalls).toBe(3);
    expect([client.balanceCalls, client.historyCalls, client.utxoCalls]).toEqual([0, 0, 0]);
    expect(cache.saveTransparent).not.toHaveBeenCalled();
    client.trackPending(address, 0, REPLACEMENT_TXID, 35_000);
    client.notifyAddress(address);
    await controller.waitForIdle();
    expect(controller.getState().record?.snapshot.unconfirmedSats).toBe(35_000);
    expect([client.balanceCalls, client.historyCalls, client.utxoCalls]).toEqual([1, 1, 1]);
    expect(cache.saveTransparent).toHaveBeenCalledWith({ height: 123, tip, addresses: [] });
    controller.close();
  });

  it.each(['fork', 'changed status', 'corrupt output', 'pending row'])('refreshes a row after %s', async reason => {
    const client = Object.assign(new FakeElectrumClient(), { tipHash: reason === 'fork' ? 'bb'.repeat(32) : tip });
    client.trackPending(address, 24, reason === 'changed status' ? REPLACEMENT_TXID : FUNDING_TXID, 41_000);
    const saved = structuredClone(block);
    if (reason === 'pending row') saved.addresses[0].history[0].height = 0;
    if (reason === 'corrupt output') saved.addresses[0].utxos[0].height = 101;
    const cache = { takeTransparent: async () => saved, saveTransparent: vi.fn(async () => {}) };
    const controller = new WalletNetworkController(() => client);
    const state = await controller.start({ wallet: SESSION, cache });
    expect(state.record?.snapshot.balanceSats).toBe(41_000);
    expect([client.balanceCalls, client.historyCalls, client.utxoCalls]).toEqual([1, 1, 1]);
    controller.close();
  });
});

describe('WalletNetworkController stateless session', () => {
  it('requests the live high-priority fee for the next block', async () => {
    const client = new FakeElectrumClient();
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });

    await expect(controller.estimateHighPriorityFeeRate()).resolves.toBe(
      BigInt(4),
    );
    expect(client.feeTarget).toBe(1);
    controller.close();
  });

  it('scans all three single-key families and exposes only the completed result', async () => {
    const client = new FakeElectrumClient();
    const controller = new WalletNetworkController(() => client);
    const states: string[] = [];
    const progress: number[] = [];
    controller.subscribe((state) => {
      states.push(state.status);
      if (state.syncPercent !== undefined) progress.push(state.syncPercent);
    });

    const state = await controller.start({ wallet: SESSION });

    expect(states).toContain('scanning');
    expect(state.status).toBe('ready');
    expect(state.record?.status).toBe('fresh');
    expect(state.record?.snapshot.addresses).toHaveLength(3);
    expect(client.addressSubscriptionCalls).toBe(3);
    expect(progress).toEqual([...progress].sort((a, b) => a - b));
    expect(progress.some((percent) => percent > 0 && percent < 99)).toBe(true);
    expect(progress.at(-1)).toBe(99);
    expect(state.record?.snapshot.history).toEqual([]);
    expect(client.balanceCalls).toBe(0);
    expect(client.historyCalls).toBe(0);
    controller.close();
  });

  it('reconciles the in-memory snapshot without hiding it on refresh and after broadcast', async () => {
    const client = new FakeElectrumClient();
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });
    const firstSnapshot = controller.getState().record?.snapshot;
    const backgroundScanRecords: boolean[] = [];
    const unsubscribe = controller.subscribe((state) => {
      if (state.status === 'scanning')
        backgroundScanRecords.push(Boolean(state.record));
    });

    await controller.refresh();
    const refreshedSnapshot = controller.getState().record?.snapshot;
    expect(client.balanceCalls).toBe(3);
    expect(client.historyCalls).toBe(3);
    expect(client.addressSubscriptionCalls).toBe(3);
    expect(refreshedSnapshot).not.toBe(firstSnapshot);
    expect(backgroundScanRecords).toContain(true);

    await expect(controller.broadcastTransaction('00', TXID)).resolves.toBe(
      TXID,
    );
    const postBroadcastSnapshot = controller.getState().record?.snapshot;
    expect(client.broadcasts).toEqual([TXID]);
    expect(client.balanceCalls).toBe(6);
    expect(client.historyCalls).toBe(6);
    expect(client.addressSubscriptionCalls).toBe(3);
    expect(controller.getState().status).toBe('ready');
    expect(controller.getState().record?.status).toBe('fresh');
    expect(postBroadcastSnapshot).not.toBe(refreshedSnapshot);
    unsubscribe();
    controller.close();
  });

  it('projects an accepted self-payment immediately and keeps partial Electrum data hidden', async () => {
    const client = new FakeElectrumClient();
    const address = ADDRESSES[2]!.address;
    client.trackPending(address, 1);
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });
    const publishedBalances: number[] = [];
    controller.subscribe((state) => {
      if (state.record)
        publishedBalances.push(state.record.snapshot.balanceSats);
    });

    await expect(
      controller.broadcastTransaction('00', TXID, {
        inputs: [
          {
            txid: FUNDING_TXID,
            vout: 0,
            valueSats: 25_000,
            address,
          },
        ],
        outputs: [{ vout: 0, valueSats: 24_000, address }],
      }),
    ).resolves.toBe(TXID);

    expect(controller.getState().record?.snapshot.balanceSats).toBe(24_000);
    expect(controller.getState().record?.snapshot.unconfirmedSats).toBe(24_000);
    expect(controller.getState().record?.snapshot.spendableSats).toBe(0);
    expect(publishedBalances).not.toContain(0);

    client.trackPending(address, 0, TXID, 24_000);
    client.notifyAddress(address);
    await controller.waitForIdle();

    expect(controller.getState().record?.snapshot.balanceSats).toBe(24_000);
    expect(controller.getState().record?.snapshot.utxos[0]?.txid).toBe(TXID);
    expect(publishedBalances).not.toContain(0);
    controller.close();
  });

  it('projects an accepted RBF replacement without a temporary double balance', async () => {
    const client = new FakeElectrumClient();
    const address = ADDRESSES[2]!.address;
    client.trackPending(address, 1);
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });
    const original = {
      txid: TXID,
      inputs: [
        {
          txid: FUNDING_TXID,
          vout: 0,
          valueSats: 25_000,
          address,
        },
      ],
      outputs: [{ vout: 0, valueSats: 24_000, address }],
    };
    await controller.broadcastTransaction('00', TXID, {
      inputs: original.inputs,
      outputs: original.outputs,
    });

    client.trackPending(address, 0, TXID, 24_000);
    client.notifyAddress(address);
    await controller.waitForIdle();

    await expect(
      controller.broadcastReplacementTransaction(
        '11',
        REPLACEMENT_TXID,
        original,
        {
          inputs: original.inputs,
          outputs: [{ vout: 0, valueSats: 23_000, address }],
        },
      ),
    ).resolves.toBe(REPLACEMENT_TXID);

    expect(client.broadcasts).toEqual([TXID, REPLACEMENT_TXID]);
    expect(controller.getState().record?.snapshot.balanceSats).toBe(23_000);
    expect(controller.getState().record?.snapshot.utxos).toEqual([
      expect.objectContaining({
        txid: REPLACEMENT_TXID,
        valueSats: 23_000,
      }),
    ]);

    client.trackPending(address, 0, REPLACEMENT_TXID, 23_000);
    client.notifyAddress(address);
    await controller.waitForIdle();
    client.pendingConfirmations = 1;
    client.advanceBlock(124);
    await controller.waitForIdle();

    expect(
      controller
        .getState()
        .record?.snapshot.history.find(
          ({ txid }) => txid === REPLACEMENT_TXID,
        )?.height,
    ).toBe(124);
    controller.close();
  });

  it('publishes the confirmed original transaction when it wins the RBF race', async () => {
    const client = new FakeElectrumClient();
    const address = ADDRESSES[2]!.address;
    client.trackPending(address, 1);
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });
    const original = {
      txid: TXID,
      inputs: [
        {
          txid: FUNDING_TXID,
          vout: 0,
          valueSats: 25_000,
          address,
        },
      ],
      outputs: [{ vout: 0, valueSats: 24_000, address }],
    };
    await controller.broadcastTransaction('00', TXID, {
      inputs: original.inputs,
      outputs: original.outputs,
    });

    client.trackPending(address, 0, TXID, 24_000);
    client.notifyAddress(address);
    await controller.waitForIdle();
    await controller.broadcastReplacementTransaction(
      '11',
      REPLACEMENT_TXID,
      original,
      {
        inputs: original.inputs,
        outputs: [{ vout: 0, valueSats: 23_000, address }],
      },
    );

    client.pendingTxid = TXID;
    client.pendingValueSats = 24_000;
    client.pendingConfirmations = 1;
    client.advanceBlock(124);
    await controller.waitForIdle();

    const snapshot = controller.getState().record?.snapshot;
    expect(snapshot?.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ txid: TXID, height: 124 }),
      ]),
    );
    expect(snapshot?.history.some(({ txid }) => txid === REPLACEMENT_TXID)).toBe(
      false,
    );
    expect(snapshot?.balanceSats).toBe(24_000);
    controller.close();
  });

  it('tracks a pending transaction through known addresses without a full HD scan', async () => {
    const client = new FakeElectrumClient();
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });

    await controller.refreshKnownAddresses([ADDRESSES[2]!.address]);

    expect(client.balanceCalls).toBe(1);
    expect(client.historyCalls).toBe(1);
    await expect(
      controller.refreshKnownAddresses(['unknown-address']),
    ).rejects.toThrow(/known wallet address/u);
    controller.close();
  });

  it('refreshes an externally received payment as soon as its address status changes', async () => {
    const client = new FakeElectrumClient();
    const address = ADDRESSES[2]!.address;
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });

    client.trackPending(address);
    client.notifyAddress(address);
    await controller.waitForIdle();

    expect(controller.getState().record?.snapshot.balanceSats).toBe(25_000);
    expect(controller.getState().record?.snapshot.unconfirmedSats).toBe(25_000);
    expect(client.balanceCalls).toBe(1);
    expect(client.historyCalls).toBe(1);
    controller.close();
  });

  it('does not rescan an unchanged wallet for every ordinary new block', async () => {
    const client = new FakeElectrumClient();
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });

    client.advanceBlock(124);
    await controller.waitForIdle();

    expect(client.balanceCalls).toBe(0);
    expect(client.historyCalls).toBe(0);
    expect(controller.getState().status).toBe('ready');
    expect(controller.getState().blockHeight).toBe(124);
    controller.close();
  });

  it('uses a new Electrum block to confirm only addresses with pending activity', async () => {
    const client = new FakeElectrumClient();
    client.trackPending(ADDRESSES[2]!.address);
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });
    expect(controller.getState().record?.snapshot.unconfirmedSats).toBe(25_000);

    client.pendingConfirmations = 1;
    client.advanceBlock(124);
    await controller.waitForIdle();

    expect(client.balanceCalls).toBe(2);
    expect(client.historyCalls).toBe(2);
    expect(controller.getState().record?.snapshot.confirmedSats).toBe(25_000);
    expect(controller.getState().record?.snapshot.unconfirmedSats).toBe(0);
    expect(controller.getState().status).toBe('ready');
    controller.close();
  });

  it('never converts a failed first scan into a zero-balance wallet', async () => {
    const client = new FakeElectrumClient();
    client.trackPending(ADDRESSES[2]!.address);
    client.failReads = true;
    const controller = new WalletNetworkController(() => client);

    await expect(controller.start({ wallet: SESSION })).rejects.toThrow();
    expect(controller.getState().status).toBe('error');
    expect(controller.getState().record).toBeUndefined();
    controller.close();
  });

  it('never treats a rejected subscription as evidence of an empty address', async () => {
    const client = new FakeElectrumClient();
    const failedSubscription = vi.spyOn(client, 'subscribeAddressStatus')
      .mockRejectedValue(new Error('subscription failed'));
    const controller = new WalletNetworkController(() => client);

    await expect(controller.start({ wallet: SESSION })).rejects.toThrow();
    expect(controller.getState().status).toBe('error');
    expect(controller.getState().record).toBeUndefined();

    failedSubscription.mockRestore();
    client.trackPending(ADDRESSES[0]!.address);
    const recovered = await controller.refresh();
    expect(recovered.record?.snapshot.balanceSats).toBe(25_000);
    controller.close();
  });

  it('detects a payment received while disconnected when subscriptions are restored', async () => {
    const client = new FakeElectrumClient();
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });
    client.loseConnection();
    client.trackPending(ADDRESSES[1]!.address);
    client.restoreConnection();
    await controller.waitForIdle();

    expect(controller.getState().record?.status).toBe('fresh');
    expect(controller.getState().record?.snapshot.balanceSats).toBe(25_000);
    expect(client.historyCalls).toBe(1);
    expect(client.balanceCalls).toBe(1);
    expect(client.addressSubscriptionCalls).toBe(6);
    controller.close();
  });

  it('reconciles both formerly funded and formerly empty addresses after a reorg', async () => {
    const client = new FakeElectrumClient();
    client.trackPending(ADDRESSES[0]!.address, 1);
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });
    client.trackPending(ADDRESSES[2]!.address, 1, REPLACEMENT_TXID, 10_000);
    client.advanceBlock(122);
    await controller.waitForIdle();

    const snapshot = controller.getState().record?.snapshot;
    expect(snapshot?.balanceSats).toBe(10_000);
    expect(snapshot?.history.map(entry => entry.txid)).toEqual([REPLACEMENT_TXID]);
    controller.close();
  });

  it('marks an in-memory result stale on disconnect and blocks its use', async () => {
    const client = new FakeElectrumClient();
    const controller = new WalletNetworkController(() => client);
    await controller.start({ wallet: SESSION });
    client.loseConnection();

    expect(controller.getState().status).toBe('stale');
    expect(controller.getState().record?.status).toBe('stale');
    await expect(controller.broadcastTransaction('00', TXID)).rejects.toThrow(
      'fresh connected',
    );
    controller.close();
  });
});

describe('Testnet HD subscription discovery', () => {
  const wallet: WalletSessionSummary = {
    sessionId: 'testnet-session',
    source: 'bip39-hd',
    hd: true,
    primaryAddresses: [],
  };
  let deriveAddresses: HdAddressDeriver;
  let deriveMainnet: HdAddressDeriver;

  async function recoverTaprootRange(client: FakeElectrumClient, toIndex: number, fromIndex = 40) {
    const controller = new WalletNetworkController(() => client, 2, 'testnet');
    await controller.start({ wallet, deriveAddresses });
    const { record } = await controller.recoverRanges([{
      account: 0, accountKey: 'taproot', branch: 'external', fromIndex, toIndex,
    }]);
    return { controller, record };
  }

  beforeAll(async () => {
    const wasm = await instantiateNitoWasmCrypto(
      await readFile(resolve('public/wasm/nito_wallet_crypto_web.wasm')),
      target => target.fill(0x5a),
    );
    const mnemonic =
      'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
    deriveMainnet = async (_sessionId, requests) =>
      wasm.invoke<DerivedAddress[]>('deriveAddresses', { mnemonic, requests });
    deriveAddresses = async (sessionId, requests) =>
      (await deriveMainnet(sessionId, requests)).map(entry => ({
        ...entry,
        address: encodeWalletAddressForNetwork(entry.address, entry.scriptHex, 'testnet'),
      }));
  });

  describe('negotiated HD subscriptions', () => {
    const many = 'blockchain.nito.scripthash.subscribe_many';
    const single = 'blockchain.scripthash.subscribe';
    const clients: NitoElectrumClient[] = [];

    afterEach(() => {
      for (const client of clients.splice(0)) client.disconnect();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    });

    function session() {
      const client = new NitoElectrumClient(undefined, { network: 'testnet' });
      clients.push(client);
      const groups: string[][] = [];
      const individual: string[] = [];
      const sockets: Socket[] = [];
      const peer = {
        enabled: true,
        peak: 0,
        group: (hashes: string[]): unknown => hashes.map(scripthash => ({ scripthash, status: null })),
      };
      let active = 0;
      class Socket {
        onopen?: () => void;
        onmessage?: (event: { data: string }) => void;
        onclose?: () => void;
        constructor() { sockets.push(this); queueMicrotask(() => this.onopen?.()); }
        emit(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }); }
        close() { this.onclose?.(); }
        send(raw: string) {
          const { method, params, id } = JSON.parse(raw) as { method: string; params: unknown[]; id: number };
          if (method === many) {
            const hashes = params[0] as string[];
            groups.push(hashes);
            peer.peak = Math.max(peer.peak, ++active);
            queueMicrotask(() => {
              const result = peer.group(hashes);
              active--;
              this.emit(result instanceof Error
                ? { id, error: { code: 'code' in result ? result.code : -32601, message: result.message } }
                : { id, result });
            });
            return;
          }
          if (method === single) individual.push(params[0] as string);
          const result = {
            'server.version': ['ElectrumX', '1.4'],
            'server.features': {
              genesis_hash: NITO_NETWORKS.testnet.genesisHash,
              ...(peer.enabled && { nito_scripthash_subscribe_many: 20, nito_orchard_compact_v3: true }),
            },
            'blockchain.headers.subscribe': { height: 123 },
            [single]: null,
          }[method];
          queueMicrotask(() => this.emit({ id, result }));
        }
      }
      vi.stubGlobal('WebSocket', Socket);
      return { client, sockets, groups, individual, peer };
    }

    function pendingPayment(client: NitoElectrumClient, address: string) {
      vi.spyOn(client, 'getAddressHistory').mockResolvedValue([{ address, txid: TXID, height: 0 }]);
      vi.spyOn(client, 'getAddressUtxos').mockResolvedValue([{
        address, txid: TXID, vout: 0, height: 0, confirmations: 0, valueSats: 25_000,
      }]);
      return vi.spyOn(client, 'getAddressBalance').mockResolvedValue({
        confirmedSats: 0, unconfirmedSats: 25_000, totalSats: 25_000,
      });
    }

    it('opens 160 empty addresses in 8 bounded calls and restores per socket capabilities', async () => {
      const { client, groups, individual, sockets, peer } = session();
      const controller = new WalletNetworkController(() => client, undefined, 'testnet');
      const { record } = await controller.start({ wallet, deriveAddresses });
      expect(record?.snapshot.addresses).toHaveLength(160);
      expect(groups.map(group => group.length)).toEqual(Array(8).fill(20));
      expect(new Set(groups.flat()).size).toBe(160);
      expect(peer.peak).toBe(2);
      expect(individual).toHaveLength(0);
      expect(client.orchardCompactV3).toBe(true);
      expect(client.getRequestMetrics().totalRequests).toBe(11);
      sockets[0]!.close();
      expect(client.orchardCompactV3).toBe(false);
      expect(client.groupedSubscriptions).toBe(false);
      peer.enabled = false;
      await client.connect();
      await controller.waitForIdle();
      expect(client.orchardCompactV3).toBe(false);
      expect(groups).toHaveLength(8);
      expect(individual).toHaveLength(160);
      expect(controller.getState().status).toBe('ready');
      controller.close();
    });

    it('restores on a fresh socket while both old batches are waiting to retry', async () => {
      const { client, sockets, groups, peer } = session();
      const entries = await deriveAddresses(wallet.sessionId, Array.from({ length: 40 }, (_, index) => ({
        path: `m/86'/1'/0'/0/${index}`, scriptType: 'p2tr',
      })));
      vi.useFakeTimers();
      await client.connect();
      const active = vi.fn();
      const subscriptions = await Promise.all(entries.map(a => client.subscribeAddressStatus(a.address, active)));
      const normalReply = peer.group;
      peer.group = () => Object.assign(new Error('temporary error'), { code: 1 });
      const stale = vi.fn();
      const attempts = Promise.allSettled(entries.map(a => client.subscribeAddressStatus(a.address, stale)));
      await vi.advanceTimersByTimeAsync(1);
      expect(groups.map(group => group.length)).toEqual([20, 20, 20, 20]);
      expect(peer.peak).toBe(2);
      sockets[0]!.close();
      peer.group = normalReply;
      const reconnect = client.connect();
      await vi.advanceTimersByTimeAsync(50);
      expect(active).toHaveBeenCalledTimes(40);
      await reconnect;
      await vi.advanceTimersByTimeAsync(200);
      expect((await attempts).every(result => result.status === 'rejected')).toBe(true);
      expect(stale).not.toHaveBeenCalled();
      expect(groups).toHaveLength(6);
      expect(sockets).toHaveLength(2);
      expect(client.connected).toBe(true);
      subscriptions.forEach(sub => sub.unsubscribe());
    });

    it('can restore the same watches after a failed restore handshake', async () => {
      const { client, sockets, groups, peer } = session();
      const entries = await deriveAddresses(wallet.sessionId, [0, 1].map(index => ({
        path: `m/86'/1'/0'/0/${index}`, scriptType: 'p2tr',
      })));
      const listener = vi.fn();
      await client.connect();
      const subscriptions = await Promise.all(entries.map(a => client.subscribeAddressStatus(a.address, listener)));
      const normalReply = peer.group;
      peer.group = () => Object.assign(new Error('restore failed'), { code: 1 });
      sockets[0]!.close();
      await expect(client.connect()).rejects.toThrow('restore failed');
      expect(client.groupedSubscriptions).toBe(false);
      expect(listener).not.toHaveBeenCalled();
      peer.group = normalReply;
      await client.connect();
      expect(groups).toHaveLength(3);
      expect(listener).toHaveBeenCalledTimes(2);
      subscriptions.forEach(sub => sub.unsubscribe());
    });

    it('replays grouped subscriptions on reconnect and falls back when the method is missing', async () => {
      const { client, groups, individual, sockets, peer } = session();
      const entries = await deriveAddresses(wallet.sessionId, [0, 1].map(index => ({
        path: `m/86'/1'/0'/0/${index}`, scriptType: 'p2tr',
      })));
      const listener = vi.fn();
      await client.connect();
      const subscriptions = await Promise.all(entries.map(a => client.subscribeAddressStatus(a.address, listener)));
      expect(groups).toHaveLength(1);
      peer.group = () => new Error('method not found');
      sockets[0]!.close();
      await client.connect();
      expect(groups).toHaveLength(2);
      expect(individual).toEqual(groups[0]);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(client.groupedSubscriptions).toBe(false);
      subscriptions.forEach(sub => sub.unsubscribe());
    });

    it('retries individually once on a missing method and remembers this until reconnect', async () => {
      const { client, groups, individual, peer } = session();
      peer.group = () => new Error('method not found');
      const controller = new WalletNetworkController(() => client, undefined, 'testnet');
      const { record } = await controller.start({ wallet, deriveAddresses });
      expect(record?.snapshot.addresses).toHaveLength(160);
      expect(groups.length).toBeGreaterThan(0);
      expect(groups.length).toBeLessThanOrEqual(2);
      expect(individual).toHaveLength(160);
      expect(new Set(individual).size).toBe(160);
      expect(client.groupedSubscriptions).toBe(false);
      controller.close();
    });

    it('keeps individual watches alive outside discovery after a grouped recovery', async () => {
      const { client, groups, sockets } = session();
      const controller = new WalletNetworkController(() => client, undefined, 'testnet');
      await controller.start({ wallet, deriveAddresses });
      const { record } = await controller.recoverRanges([{
        account: 0, accountKey: 'taproot', branch: 'external', fromIndex: 40, toIndex: 59,
      }]);
      // Recovery includes both the current and legacy Testnet derivation paths.
      expect(groups.map(group => group.length)).toEqual(Array(10).fill(20));
      expect(new Set(groups.flat()).size).toBe(200);
      const recovered = record!.snapshot.addresses.find(a => a.ownerKind === 'hd' && a.index === 40)!;
      const { address } = recovered;
      const hash = addressToElectrumScripthash(address, 'testnet');
      const balance = pendingPayment(client, address);
      sockets[0]!.emit({ method: single, params: [hash, TXID] });
      await controller.waitForIdle();
      expect(balance.mock.calls).toEqual([[address]]);
      expect(controller.getState().record?.snapshot.unconfirmedSats).toBe(25_000);
      controller.close();
    });

    it('keeps an incoming payment notified before its empty group response', async () => {
      const { client, sockets, peer } = session();
      const [entry] = await deriveAddresses(wallet.sessionId, [{ path: "m/86'/1'/0'/0/1", scriptType: 'p2tr' }]);
      const hash = addressToElectrumScripthash(entry!.address, 'testnet');
      const group = peer.group;
      peer.group = hashes => {
        if (hashes.includes(hash)) sockets[0]!.emit({ method: single, params: [hash, TXID] });
        return group(hashes);
      };
      pendingPayment(client, entry!.address);
      const controller = new WalletNetworkController(() => client, 2, 'testnet');
      const { record } = await controller.start({ wallet, deriveAddresses });
      expect(record?.snapshot.unconfirmedSats).toBe(25_000);
      controller.close();
    });

    it.each(['missing', 'reordered', 'duplicate', 'invalid'])('rejects %s group rows as a whole', async mode => {
      const { client, peer, individual } = session();
      peer.group = hashes => {
        const rows = hashes.map(scripthash => ({ scripthash, status: null }));
        if (mode === 'missing') return rows.slice(1);
        if (mode === 'reordered') return rows.reverse();
        if (mode === 'duplicate') return rows.fill(rows[0]!);
        return rows.map(row => ({ ...row, status: '' }));
      };
      const controller = new WalletNetworkController(() => client, 2, 'testnet');
      await expect(controller.start({ wallet, deriveAddresses })).rejects.toThrow('NETWORK_SYNC_FAILED');
      const result = controller.getState();
      expect(result.status).toBe('error');
      expect(result.record).toBeUndefined();
      expect(individual).toHaveLength(0);
      controller.close();
    });
  });

  it('subscribes once to all 160 unused addresses without separate history, balance or UTXO queries', async () => {
    const client = new FakeElectrumClient();
    const controller = new WalletNetworkController(() => client, undefined, 'testnet');
    const { record } = await controller.start({ wallet, deriveAddresses });

    expect(record?.snapshot.coverage).toHaveLength(8);
    expect(record?.snapshot.addresses).toHaveLength(160);
    expect(client.addressSubscriptionCalls).toBe(160);
    expect(client.historyCalls).toBe(0);
    expect(client.balanceCalls).toBe(0);
    expect(client.utxoCalls).toBe(0);
    controller.close();
  });

  it.each([['mainnet', 320], ['testnet', 160]] as const)(
    'extends the %s receive gap with four calls on the first payment',
    async (network, openingCount) => {
      const client = new FakeElectrumClient();
      const controller = new WalletNetworkController(() => client, undefined, network);
      const { record } = await controller.start({ wallet, deriveAddresses: network === 'mainnet' ? deriveMainnet : deriveAddresses });
      expect(client.addressSubscriptionCalls).toBe(openingCount);
      const first = record!.snapshot.addresses.find(a => a.ownerKind === 'hd' &&
        a.scriptType === 'p2tr' && a.branch === 'external' && a.index === 0)!;
      client.trackPending(first.address);
      client.notifyAddress(first.address);
      await controller.waitForIdle();
      const snapshot = controller.getState().record?.snapshot;
      expect(snapshot?.unconfirmedSats).toBe(25_000);
      expect(snapshot?.addresses).toHaveLength(openingCount + 1);
      expect(snapshot?.coverage).toContainEqual(expect.objectContaining({
        accountKey: 'taproot', branch: 'external', highestScannedIndex: 20, lastUsedIndex: 0, trailingUnused: 20,
      }));
      expect([client.historyCalls, client.balanceCalls, client.utxoCalls, client.addressSubscriptionCalls - openingCount])
        .toEqual([1, 1, 1, 1]);
      controller.close();
    },
  );

  it('extends the gap past a spent address and discovers later funds', async () => {
    const client = new FakeElectrumClient();
    const [spent, funded] = await deriveAddresses(wallet.sessionId, [
      { path: "m/86'/1'/0'/0/19", scriptType: 'p2tr' },
      { path: "m/86'/1'/0'/0/39", scriptType: 'p2tr' },
    ]);
    client.spentAddress = spent!.address;
    client.trackPending(funded!.address);
    const controller = new WalletNetworkController(() => client, undefined, 'testnet');
    const { record } = await controller.start({ wallet, deriveAddresses });

    expect(record?.snapshot.balanceSats).toBe(25_000);
    expect(record?.snapshot.history).toContainEqual(
      expect.objectContaining({ address: spent!.address, txid: TXID }),
    );
    expect(record?.snapshot.coverage).toContainEqual(expect.objectContaining({
      accountKey: 'taproot', branch: 'external', highestScannedIndex: 59, trailingUnused: 20,
    }));
    expect(client.addressSubscriptionCalls).toBe(200);
    expect(client.historyCalls).toBe(2);
    expect(client.balanceCalls).toBe(2);
    controller.close();
  });

  it('retains a notification that arrives before the initial empty subscription reply', async () => {
    const client = new FakeElectrumClient();
    const [receiving] = await deriveAddresses(wallet.sessionId, [
      { path: "m/86'/1'/0'/0/1", scriptType: 'p2tr' },
    ]);
    const subscribe = client.subscribeAddressStatus.bind(client);
    vi.spyOn(client, 'subscribeAddressStatus').mockImplementation(async (address, listener) => {
      const initial = await subscribe(address, listener);
      if (address === receiving!.address && initial.status === null) {
        client.trackPending(address);
        client.notifyAddress(address);
      }
      return initial;
    });
    const controller = new WalletNetworkController(() => client, 2, 'testnet');
    const { record } = await controller.start({ wallet, deriveAddresses });

    expect(record?.snapshot.balanceSats).toBe(25_000);
    expect(record?.snapshot.coverage).toContainEqual(expect.objectContaining({
      accountKey: 'taproot', branch: 'external', highestScannedIndex: 3, trailingUnused: 2,
    }));
    controller.close();
  });

  it('tracks the first payment to an explicitly recovered address beyond the normal gap', async () => {
    const client = new FakeElectrumClient();
    const { controller, record } = await recoverTaprootRange(client, 40);
    const [deep] = await deriveAddresses(wallet.sessionId, [
      { path: "m/86'/1'/0'/0/40", scriptType: 'p2tr' },
    ]);
    const address = deep!.address;
    expect(record?.snapshot.addresses).toContainEqual(
      expect.objectContaining({ address, used: false }),
    );

    client.trackPending(address);
    client.notifyAddress(address);
    await controller.waitForIdle();
    const received = controller.getState().record?.snapshot;
    expect(received?.unconfirmedSats).toBe(25_000);
    expect(received?.confirmedSats).toBe(0);
    expect(received?.history).toContainEqual({ txid: FUNDING_TXID, address, height: 0 });
    expect(client.historyCalls).toBe(1);
    expect(client.balanceCalls).toBe(1);

    client.pendingConfirmations = 1;
    client.advanceBlock(124);
    await controller.waitForIdle();
    const confirmed = controller.getState().record?.snapshot;
    expect(confirmed?.confirmedSats).toBe(25_000);
    expect(confirmed?.unconfirmedSats).toBe(0);
    expect(confirmed?.history).toContainEqual({ txid: FUNDING_TXID, address, height: 124 });
    expect(client.historyCalls).toBe(2);
    expect(client.balanceCalls).toBe(2);
    controller.close();
  });

  it('extends the gap through an already recovered and funded address without reading or counting it twice', async () => {
    const client = new FakeElectrumClient();
    const { controller } = await recoverTaprootRange(client, 3, 3);
    const [gap, recovered] = await deriveAddresses(wallet.sessionId, [1, 3].map(index => ({
      path: `m/86'/1'/0'/0/${index}`, scriptType: 'p2tr',
    })));
    client.trackPending(recovered!.address);
    client.notifyAddress(recovered!.address);
    await controller.waitForIdle();
    const reads = vi.spyOn(client, 'getAddressHistory');
    client.spentAddress = gap!.address;
    client.notifyAddress(gap!.address);
    await controller.waitForIdle();
    const snapshot = controller.getState().record?.snapshot;
    expect(reads.mock.calls).toEqual([[gap!.address]]);
    expect(snapshot?.balanceSats).toBe(25_000);
    expect(snapshot?.coverage).toContainEqual(expect.objectContaining({
      mode: 'gap', accountKey: 'taproot', branch: 'external', highestScannedIndex: 5, lastUsedIndex: 3,
    }));
    controller.close();
  });

  it('refreshes a recovered address when its notification is queued with gap discovery', async () => {
    const client = new FakeElectrumClient();
    const { controller } = await recoverTaprootRange(client, 41);
    const [gap, funded, empty] = await deriveAddresses(wallet.sessionId, [1, 40, 41].map(index => ({
      path: `m/86'/1'/0'/0/${index}`, scriptType: 'p2tr',
    })));
    client.spentAddress = gap!.address;
    client.trackPending(funded!.address);
    const getHistory = client.getAddressHistory.bind(client);
    const historyReads = vi.spyOn(client, 'getAddressHistory').mockImplementationOnce((address) => {
      client.notifyAddress(funded!.address);
      client.notifyAddress(gap!.address);
      return getHistory(address);
    });
    const { record } = await controller.refreshKnownAddresses([gap!.address]);

    expect(record?.snapshot.history).toContainEqual({ txid: FUNDING_TXID, address: funded!.address, height: 0 });
    expect(record?.snapshot.unconfirmedSats).toBe(25_000);
    expect(record?.snapshot.coverage).toContainEqual(expect.objectContaining({
      mode: 'gap', accountKey: 'taproot', branch: 'external', highestScannedIndex: 3, trailingUnused: 2,
    }));
    expect(historyReads).not.toHaveBeenCalledWith(empty!.address);
    controller.close();
  });

  it('retries the first recovered payment after a read failure without a second notification', async () => {
    const client = new FakeElectrumClient();
    const { controller } = await recoverTaprootRange(client, 41);
    const [funded, empty] = await deriveAddresses(wallet.sessionId, [40, 41].map(index => ({
      path: `m/86'/1'/0'/0/${index}`, scriptType: 'p2tr',
    })));
    client.trackPending(funded!.address);
    client.failReads = true;
    client.notifyAddress(funded!.address);
    await controller.waitForIdle();
    expect(controller.getState().record?.status).toBe('stale');

    client.failReads = false;
    const historyReads = vi.spyOn(client, 'getAddressHistory');
    const { record } = await controller.refresh();
    expect(record?.status).toBe('fresh');
    expect(record?.snapshot.unconfirmedSats).toBe(25_000);
    expect(historyReads).not.toHaveBeenCalledWith(empty!.address);
    controller.close();
  });
});
