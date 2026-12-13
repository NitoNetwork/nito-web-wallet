import { afterEach, describe, expect, it, vi } from 'vitest';
import { bech32, bech32m } from 'bech32';

import {
  addressToElectrumScripthash,
  ELECTRUM_MAX_MESSAGE_CHARACTERS,
  ELECTRUM_MAX_TRANSACTION_HEX_CHARACTERS,
  ElectrumInvalidResponseError,
  ElectrumRpcError,
  electrumScripthashFromScript,
  NitoElectrumClient,
  NITO_ELECTRUM_SERVERS,
  scriptPubKeyForNitoAddress,
} from './electrum';
import { NITO_ELECTRUM_WSS_ORIGINS } from './electrumServers';
import { NITO_NETWORKS } from './nitoNetworks';

const ADDRESS = 'nito1qcr8te4kr609gcawutmrza0j4xv80jy8z540c02';
const toHex = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

describe('Nito Electrum helpers', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('keeps the two audited public endpoints WSS-only', () => {
    expect(NITO_ELECTRUM_SERVERS).toEqual([
      { host: 'electrum1.nito.network', port: 50005, protocol: 'wss', priority: 1 },
      { host: 'electrum1.nitopool.online', port: 50005, protocol: 'wss', priority: 2 },
    ]);
    expect(
      NITO_ELECTRUM_SERVERS.map(({ host, port }) => `wss://${host}:${port}`),
    ).toEqual(NITO_ELECTRUM_WSS_ORIGINS.slice(0, 2));
    expect(NITO_ELECTRUM_WSS_ORIGINS).toContain('wss://electrum.testnet.nito.network:51005');
  });

  it('builds the P2WPKH script and reversed SHA-256 scripthash used by ElectrumX', () => {
    const script = scriptPubKeyForNitoAddress(ADDRESS);
    expect(toHex(script)).toBe('0014c0cebcd6c3d3ca8c75dc5ec62ebe55330ef910e2');
    expect(electrumScripthashFromScript(script)).toBe(
      '6e4f16236139f15046b38f399a683fb2aa8edf5fd128b3e5db017fb0ac74078a',
    );
    expect(addressToElectrumScripthash(ADDRESS)).toBe(
      '6e4f16236139f15046b38f399a683fb2aa8edf5fd128b3e5db017fb0ac74078a',
    );
  });

  it('separates testnet and mainnet address encodings', () => {
    const testnetAddress = bech32.encode('tn', bech32.decode(ADDRESS).words);
    expect(scriptPubKeyForNitoAddress(testnetAddress, 'testnet')).toEqual(
      scriptPubKeyForNitoAddress(ADDRESS),
    );
    expect(() => scriptPubKeyForNitoAddress(testnetAddress)).toThrow();
    expect(() => scriptPubKeyForNitoAddress(ADDRESS, 'testnet')).toThrow();
    expect(() =>
      scriptPubKeyForNitoAddress('1BoatSLRHtKNngkdXEeobR76b53LETtpyT', 'testnet'),
    ).toThrow();
  });

  it.each(['mainnet', 'testnet'] as const)(
    'checks the advertised %s genesis before opening a testnet session',
    async (advertisedNetwork) => {
      const methods: string[] = [];
      class HandshakeSocket {
        onopen?: () => void;
        onmessage?: (event: { data: string }) => void;

        constructor() {
          queueMicrotask(() => this.onopen?.());
        }

        send(raw: string) {
          const { id, method } = JSON.parse(raw) as { id: number; method: string };
          methods.push(method);
          const result = {
            'server.version': ['ElectrumX', '1.4'],
            'server.features': { genesis_hash: NITO_NETWORKS[advertisedNetwork].genesisHash },
            'blockchain.headers.subscribe': { height: 399 },
          }[method];
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id, result }) }));
        }

        close() {}
      }

      vi.stubGlobal('WebSocket', HandshakeSocket);
      const client = new NitoElectrumClient(undefined, { network: 'testnet' });
      expect(client.currentServerUrl).toBe('wss://electrum.testnet.nito.network:51005');
      try {
        if (advertisedNetwork === 'testnet') {
          await client.connect();
          expect(client.blockHeight).toBe(399);
        } else {
          await expect(client.connect()).rejects.toThrow('unexpected genesis hash');
          expect(client.connected).toBe(false);
          expect(methods).toEqual(['server.version', 'server.features']);
        }
      } finally {
        client.disconnect();
      }
    },
  );

  it('accepts only canonical public witness versions and program lengths', () => {
    const wrongP2wpkhLength = bech32.encode(
      'nito',
      [0, ...bech32.toWords(Uint8Array.from({ length: 32 }, () => 1))],
    );
    const wrongTaprootLength = bech32m.encode(
      'nito',
      [1, ...bech32.toWords(Uint8Array.from({ length: 20 }, () => 2))],
    );
    const wrongWitnessVersion = bech32m.encode(
      'nito',
      [2, ...bech32.toWords(Uint8Array.from({ length: 32 }, () => 3))],
    );

    expect(() => scriptPubKeyForNitoAddress(wrongP2wpkhLength)).toThrow(
      'Invalid public witness address',
    );
    expect(() => scriptPubKeyForNitoAddress(wrongTaprootLength)).toThrow(
      'Invalid public witness address',
    );
    expect(() => scriptPubKeyForNitoAddress(wrongWitnessVersion)).toThrow(
      'Private address unavailable',
    );
    expect(() =>
      scriptPubKeyForNitoAddress(`${ADDRESS.slice(0, 8).toUpperCase()}${ADDRESS.slice(8)}`),
    ).toThrow('mixed-case');
    expect(toHex(scriptPubKeyForNitoAddress(ADDRESS.toUpperCase()))).toBe(
      toHex(scriptPubKeyForNitoAddress(ADDRESS)),
    );
  });

  it('notifies advances, lower reorg heights and same-height header changes', () => {
    const client = new NitoElectrumClient();
    client.blockHeight = 100;
    const updates: [number, number][] = [];
    const unsubscribe = client.subscribeBlockHeight((height, previous) =>
      updates.push([height, previous]),
    );
    const handleMessage = (
      client as unknown as { handleMessage(raw: string): void }
    ).handleMessage.bind(client);

    handleMessage(
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: 100, hex: 'aa' }] }),
    );
    handleMessage(
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: 101, hex: 'bb' }] }),
    );
    handleMessage(
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: 101, hex: 'cc' }] }),
    );
    handleMessage(
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: 99, hex: 'dd' }] }),
    );
    unsubscribe();

    expect(updates).toEqual([
      [101, 100],
      [101, 101],
      [99, 101],
    ]);
  });

  it('converts the next-block Electrum estimate from coin/kB to nitoshi/vByte', async () => {
    const client = new NitoElectrumClient();
    const requestSpy = vi
      .spyOn(client, 'request')
      .mockResolvedValueOnce(0.00002);

    await expect(client.estimateFeeRate(1)).resolves.toBe(BigInt(2));
    expect(requestSpy).toHaveBeenCalledWith('blockchain.estimatefee', [1]);

    for (const [estimate, rate] of [[0.00005, 5], [0.00001, 1], [0.000051, 6]]) {
      requestSpy.mockResolvedValueOnce(estimate);
      await expect(client.estimateFeeRate(1)).resolves.toBe(BigInt(rate));
    }

    requestSpy.mockResolvedValueOnce(-1);
    await expect(client.estimateFeeRate(1)).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );
  });

  it('rejects malformed financial RPC responses instead of inventing values', async () => {
    const client = new NitoElectrumClient();
    const requestSpy = vi
      .spyOn(client, 'request')
      .mockResolvedValue({ confirmed: '100', unconfirmed: 0 });

    await expect(client.getAddressBalance(ADDRESS)).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );

    requestSpy.mockResolvedValueOnce([
      { tx_hash: 'not-a-txid', tx_pos: 0, value: 1, height: 1 },
    ]);
    await expect(client.getAddressUtxos(ADDRESS)).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );

    requestSpy.mockResolvedValueOnce([
      { tx_hash: 'ab'.repeat(32), height: Number.NaN },
    ]);
    await expect(client.getAddressHistory(ADDRESS)).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );

    requestSpy.mockResolvedValueOnce('not-transaction-hex');
    await expect(client.getTransactionHex('ab'.repeat(32))).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );

    const handleMessage = (
      client as unknown as { handleMessage(raw: string): void }
    ).handleMessage.bind(client);
    expect(() => handleMessage('null')).toThrow(ElectrumInvalidResponseError);
    expect(() =>
      handleMessage(
        JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{}] }),
      ),
    ).toThrow(ElectrumInvalidResponseError);
  });

  it('bounds hostile WebSocket messages, transaction payloads and subscription hashes', async () => {
    const client = new NitoElectrumClient();
    client.blockHeight = 321;
    const handleMessage = (
      client as unknown as { handleMessage(raw: string): void }
    ).handleMessage.bind(client);

    expect(() => handleMessage(' '.repeat(ELECTRUM_MAX_MESSAGE_CHARACTERS + 1))).toThrow(
      ElectrumInvalidResponseError,
    );
    expect(() =>
      handleMessage(JSON.stringify({ id: 1.5, result: null })),
    ).toThrow(ElectrumInvalidResponseError);
    expect(() =>
      handleMessage({
        toString: () => JSON.stringify({
          method: 'blockchain.scripthash.subscribe',
          params: ['ab'.repeat(32), 'not-a-status-hash'],
        }),
      }.toString()),
    ).toThrow(ElectrumInvalidResponseError);
    expect(() =>
      handleMessage(JSON.stringify({
        method: 'blockchain.scripthash.subscribe',
        params: ['not-a-scripthash', null],
      })),
    ).toThrow(ElectrumInvalidResponseError);
    for (const malformed of [
      '{}',
      JSON.stringify({ method: '', params: [] }),
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [null] }),
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: -1 }] }),
      JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height: '321' }] }),
    ]) {
      try {
        handleMessage(malformed);
      } catch (error) {
        expect(error).toBeInstanceOf(ElectrumInvalidResponseError);
      }
      expect(client.blockHeight).toBe(321);
    }

    const requestSpy = vi.spyOn(client, 'request');
    requestSpy.mockResolvedValueOnce('00'.repeat(
      ELECTRUM_MAX_TRANSACTION_HEX_CHARACTERS / 2 + 1,
    ));
    await expect(client.getTransactionHex('ab'.repeat(32))).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );
    await expect(
      client.broadcastTransaction(
        '00'.repeat(ELECTRUM_MAX_TRANSACTION_HEX_CHARACTERS / 2 + 1),
      ),
    ).rejects.toThrow('invalid transaction payload');
  });

  it.each([
    ['v2', -32600], ['v2', 1], ['v3', -32600], ['v3', 1], ['v3', -32601],
  ] as const)('returns a rejected %s compact range (%i) without replay or disconnect', async (version, code) => {
    const error = new ElectrumRpcError('range rejected', code);
    const client = new NitoElectrumClient();
    client.connected = true;
    const transport = client as unknown as { requestRaw(method: string, params: unknown[]): Promise<unknown> };
    const request = vi.spyOn(transport, 'requestRaw').mockRejectedValue(error);
    await expect(client.request(`blockchain.nito.private.${version}.get_compact_range`, [0, 500, 'ab'.repeat(32)]))
      .rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(1);
    expect(client.connected).toBe(true);
  });

  it('checks the live header before relaying Orchard and lets transparent sends through at activation', async () => {
    const client = new NitoElectrumClient(undefined, { network: 'mainnet' });
    client.connected = true;
    const transport = client as unknown as {
      requestRaw(method: string, params: unknown[]): Promise<string>;
      handleMessage(message: string): void;
    };
    const txid = 'ab'.repeat(32);
    const relay = vi.spyOn(transport, 'requestRaw').mockResolvedValue(txid);
    const tip = (height: number) => transport.handleMessage(JSON.stringify({
      method: 'blockchain.headers.subscribe', params: [{ height, hex: '12'.repeat(80) }],
    }));
    const shielded = '03000000000700';
    const privateSpend = '0300000000060000';
    await expect(client.broadcastTransaction(shielded, txid)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    tip(NITO_NETWORKS.mainnet.orchardActivationHeight);
    await expect(client.broadcastTransaction(privateSpend, txid)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    expect(relay).not.toHaveBeenCalled();
    await expect(client.broadcastTransaction('02000000000100', txid)).resolves.toBe(txid);
    tip(NITO_NETWORKS.mainnet.orchardActivationHeight + 1);
    await expect(client.broadcastTransaction(privateSpend, txid)).resolves.toBe(txid);
    tip(NITO_NETWORKS.mainnet.orchardActivationHeight - 1);
    await expect(client.broadcastTransaction(shielded, txid)).rejects.toMatchObject({ code: 'ORCHARD_PREPARED_STALE' });
    expect(relay).toHaveBeenCalledTimes(2);
  });

  it('uses the local txid and rejects a conflicting broadcast response', async () => {
    const client = new NitoElectrumClient();
    vi.spyOn(client, 'request').mockResolvedValue('ab'.repeat(32));

    await expect(client.broadcastTransaction('00', 'ab'.repeat(32))).resolves.toBe(
      'ab'.repeat(32),
    );
    await expect(client.broadcastTransaction('00', 'cd'.repeat(32))).rejects.toBeInstanceOf(
      ElectrumInvalidResponseError,
    );
  });

  it('pings idle sockets during a long proof and stops as soon as the proof ends', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    class IdleSocket {
      onopen?: () => void;
      onmessage?: (event: { data: string }) => void;
      constructor() { queueMicrotask(() => this.onopen?.()); }
      send(raw: string) {
        const { method, id } = JSON.parse(raw) as { method: string; id: number };
        calls.push(method);
        const result = method === 'server.version' ? ['ElectrumX', '1.4']
          : method === 'blockchain.headers.subscribe' ? { height: 123 } : null;
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id, result }) }));
      }
      close() {}
    }
    vi.stubGlobal('WebSocket', IdleSocket);
    const client = new NitoElectrumClient();
    await client.connect();
    calls.length = 0;
    const stop = client.keepAliveWhileProving();
    await vi.advanceTimersByTimeAsync(120_000);
    await client.request('wallet.read');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual(['wallet.read']);
    await vi.advanceTimersByTimeAsync(420_000);
    expect(calls).toEqual(['wallet.read', 'server.ping', 'server.ping']);
    stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(calls).toHaveLength(3);
    client.disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('shares one socket handshake across concurrent connect calls', async () => {
    class FakeWebSocket {
      static instances = 0;

      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(_url: string) {
        FakeWebSocket.instances += 1;
        queueMicrotask(() => this.onopen?.());
      }

      send(raw: string) {
        const request = JSON.parse(raw) as { id: number; method: string };
        const result =
          request.method === 'blockchain.headers.subscribe'
            ? { height: 123 }
            : ['Nito-ElectrumX', '1.4'];
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ id: request.id, result }) });
        });
      }

      close() {
        this.onclose?.();
      }
    }

    vi.stubGlobal('WebSocket', FakeWebSocket);
    const client = new NitoElectrumClient();
    await Promise.all([client.connect(), client.connect(), client.connect(), client.connect()]);

    expect(FakeWebSocket.instances).toBe(1);
    expect(client.connected).toBe(true);
    expect(client.blockHeight).toBe(123);
    client.disconnect();
  });

  describe('explicit disconnect', () => {
    function setup() {
      vi.useFakeTimers();
      const sockets: Socket[] = [];
      class Socket {
        readyState = 0;
        onopen?: () => void;
        onclose?: () => void;
        onmessage?: (event: { data: string }) => void;
        methods: string[] = [];
        constructor(readonly url: string) {
          sockets.push(this);
        }
        open() {
          this.readyState = 1;
          this.onopen?.();
        }
        send(raw: string) {
          const { method, id } = JSON.parse(raw) as { method: string; id: number };
          this.methods.push(method);
          const response = method === 'server.version'
            ? { result: ['ElectrumX', '1.4'] }
            : method === 'blockchain.headers.subscribe'
              ? { result: { height: 123, hex: 'ab'.repeat(80) } }
              : { error: { code: -32603, message: 'Temporary read failure' } };
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id, ...response }) }));
        }
        close() {
          this.readyState = 3;
          this.onclose?.();
        }
      }
      vi.stubGlobal('WebSocket', Socket);
      const client = new NitoElectrumClient(undefined, { reconnectDelayMs: 1 });
      const changes = vi.fn();
      client.subscribeConnectionState(changes);
      return { client, sockets, changes };
    }

    it('closes an opening socket and cancels all handshake waiters without failover', async () => {
      const { client, sockets, changes } = setup();
      const reason = new Error('Locked');
      const requests = Promise.allSettled([client.connect(), client.request('server.ping')]);
      client.disconnect(reason);
      expect(sockets[0].readyState).toBe(3);
      expect(vi.getTimerCount()).toBe(0);
      expect(await requests).toEqual(Array(2).fill({ status: 'rejected', reason }));
      sockets[0].open(); // A late browser event cannot resurrect the closed session.
      expect(sockets[0].methods).toEqual([]);
      expect(sockets).toHaveLength(1);
      expect(client.connected).toBe(false);
      expect(client.verifiedTipToken).toBeUndefined();
      expect(changes).not.toHaveBeenCalled();
    });

    it('isolates a fresh connection from a cancelled handshake on the same client', async () => {
      const { client, sockets, changes } = setup();
      const old = client.connect();
      sockets[0].open();
      await Promise.resolve();
      expect(sockets[0].methods).toEqual(['server.version']);
      const reason = new Error('Locked');
      client.disconnect(reason);
      const next = client.connect();
      sockets[1].open();
      await expect(old).rejects.toBe(reason);
      await next;
      expect(sockets).toHaveLength(2);
      expect(sockets[1].url).toBe(sockets[0].url);
      expect(sockets[0].methods).toEqual(['server.version']);
      expect(changes).toHaveBeenCalledTimes(1);
      expect(client.connected).toBe(true);
      expect(typeof client.verifiedTipToken).toBe('symbol');
      client.disconnect();
    });

    it('cancels a delayed retry and never replays it on a fresh socket', async () => {
      const { client, sockets } = setup();
      const connected = client.connect();
      sockets[0].open();
      await connected;
      const method = 'blockchain.nito.private.v2.get_compact_range';
      const failed = client.request(method, [0, 100, 'ab'.repeat(32)]);
      await vi.advanceTimersByTimeAsync(0);
      expect(sockets[0].methods.at(-1)).toBe(method);
      expect(vi.getTimerCount()).toBe(1);
      const reason = new Error('Locked');
      client.disconnect(reason);
      expect(vi.getTimerCount()).toBe(0);
      await expect(failed).rejects.toBe(reason);
      const next = client.connect();
      sockets[1].open();
      await next;
      const token = client.verifiedTipToken;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sockets).toHaveLength(2);
      expect(sockets[1].methods).toEqual(['server.version', 'blockchain.headers.subscribe']);
      expect(client.verifiedTipToken).toBe(token);
      client.disconnect();
    });

    it('stops an automatic reconnect already in progress without scheduling another', async () => {
      const { client, sockets, changes } = setup();
      const initial = client.connect();
      sockets[0].open();
      await initial;
      sockets[0].close();
      await vi.advanceTimersByTimeAsync(1);
      expect(sockets).toHaveLength(2);
      client.disconnect();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(sockets[1].readyState).toBe(3);
      expect(sockets).toHaveLength(2);
      expect(changes.mock.calls.map(([state]) => state.connected)).toEqual([true, false]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('binds a verified tip token to one live socket, complete header and uninterrupted chain tip', async () => {
    const header = 'ab'.repeat(80);
    const other = 'cd'.repeat(80);
    const sockets: HeaderSocket[] = [];
    const duringHandshake: (symbol | undefined)[] = [];
    const client = new NitoElectrumClient(undefined, { network: 'testnet' });
    class HeaderSocket {
      readyState = 1;
      onopen?: () => void;
      onclose?: () => void;
      onmessage?: (event: { data: string }) => void;
      constructor() {
        sockets.push(this);
        queueMicrotask(() => this.onopen?.());
      }
      send(raw: string) {
        const { method, id } = JSON.parse(raw) as { method: string; id: number };
        duringHandshake.push(client.verifiedTipToken);
        const result = {
          'server.version': ['ElectrumX', '1.4'],
          'server.features': { genesis_hash: NITO_NETWORKS.testnet.genesisHash },
          'blockchain.headers.subscribe': { height: 123, hex: header },
        }[method];
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ id, result }) }));
      }
      notify(height: number, hex?: string) {
        this.onmessage?.({ data: JSON.stringify({ method: 'blockchain.headers.subscribe', params: [{ height, hex }] }) });
      }
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    vi.stubGlobal('WebSocket', HeaderSocket);
    try {
      expect(client.verifiedTipToken).toBeUndefined();
      await client.connect();
      const peer = sockets[0];
      const initial = client.verifiedTipToken;
      expect(typeof initial).toBe('symbol');
      peer.notify(123, header.toUpperCase());
      expect(client.verifiedTipToken).toBe(initial);
      peer.notify(124, other);
      const advanced = client.verifiedTipToken;
      expect(typeof advanced).toBe('symbol');
      expect(advanced).not.toBe(initial);
      peer.notify(124, header);
      expect(client.verifiedTipToken).not.toBe(advanced);
      peer.notify(123, header);
      expect(client.verifiedTipToken).not.toBe(initial);
      peer.notify(124);
      expect(client.verifiedTipToken).toBeUndefined();
      expect(client.tipHash).toBeUndefined();
      const onHeight = vi.fn();
      const stop = client.subscribeBlockHeight(onHeight);
      peer.notify(124, other);
      expect(onHeight).toHaveBeenCalledWith(124, 124);
      stop();
      peer.notify(123, header);
      const restored = client.verifiedTipToken;
      expect(typeof restored).toBe('symbol');
      peer.readyState = 2;
      expect(client.verifiedTipToken).toBeUndefined();
      peer.close();
      expect(client.verifiedTipToken).toBeUndefined();
      await client.connect();
      expect(duringHandshake).toEqual(Array(6).fill(undefined));
      const reconnected = client.verifiedTipToken;
      expect(typeof reconnected).toBe('symbol');
      expect(reconnected).not.toBe(restored);
      peer.notify(124, other);
      expect(client.verifiedTipToken).toBe(reconnected);
    } finally {
      client.disconnect();
    }
    expect(client.verifiedTipToken).toBeUndefined();
  });

  it('rotates to the secondary server after a persistently failing primary read', async () => {
    class FailingPrimaryWebSocket {
      static urls: string[] = [];

      readonly url: string;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(url: string) {
        this.url = url;
        FailingPrimaryWebSocket.urls.push(url);
        queueMicrotask(() => this.onopen?.());
      }

      send(raw: string) {
        const request = JSON.parse(raw) as { id: number; method: string };
        const primary = this.url.includes('primary.invalid');
        const response =
          request.method === 'server.version'
            ? { id: request.id, result: ['Nito-ElectrumX', '1.4'] }
            : request.method === 'blockchain.headers.subscribe'
              ? { id: request.id, result: { height: 123 } }
              : primary
                ? { id: request.id, error: { code: -32_000, message: 'primary read failed' } }
                : { id: request.id, result: ['secondary-result'] };
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(response) }));
      }

      close() {
        this.onclose?.();
      }
    }

    vi.stubGlobal('WebSocket', FailingPrimaryWebSocket);
    const client = new NitoElectrumClient([
      { host: 'primary.invalid', port: 50005, protocol: 'wss', priority: 1 },
      { host: 'secondary.invalid', port: 50005, protocol: 'wss', priority: 2 },
    ]);
    await client.connect();

    await expect(client.request('wallet.read')).rejects.toThrow('primary read failed');
    await expect(client.request('wallet.read')).resolves.toEqual(['secondary-result']);
    expect(FailingPrimaryWebSocket.urls).toEqual([
      'wss://primary.invalid:50005',
      'wss://secondary.invalid:50005',
    ]);
    client.disconnect();
  });

  it('restores address subscriptions after an unexpected reconnect', async () => {
    vi.useFakeTimers();

    const feed = 'blockchain.nito.private.v2.mempool.subscribe';
    const subscriptions: number[] = [];
    class ReconnectingWebSocket {
      static instances: ReconnectingWebSocket[] = [];

      readonly generation: number;
      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(_url: string) {
        this.generation = ReconnectingWebSocket.instances.length + 1;
        ReconnectingWebSocket.instances.push(this);
        queueMicrotask(() => this.onopen?.());
      }

      send(raw: string) {
        const request = JSON.parse(raw) as { id: number; method: string };
        if (request.method === feed) subscriptions.push(this.generation);
        const result =
          request.method === 'server.version'
            ? ['Nito-ElectrumX', '1.4']
            : request.method === 'blockchain.headers.subscribe'
              ? { height: 123, hex: 'aa' }
              : request.method === 'blockchain.scripthash.subscribe'
                ? this.generation.toString(16).padStart(64, '0')
                : request.method === feed ? null : [];
        queueMicrotask(() =>
          this.onmessage?.({ data: JSON.stringify({ id: request.id, result }) }),
        );
      }

      close() {
        this.onclose?.();
      }
    }

    vi.stubGlobal('WebSocket', ReconnectingWebSocket);
    const client = new NitoElectrumClient(
      [{ host: 'reconnect.invalid', port: 50005, protocol: 'wss', priority: 1 }],
      { reconnectDelayMs: 1 },
    );
    const connectionStates: boolean[] = [];
    client.subscribeConnectionState((state) => connectionStates.push(state.connected));
    await client.connect();
    const replayedStatuses: (string | null)[] = [];
    const subscription = await client.subscribeAddressStatus(ADDRESS, (status) =>
      replayedStatuses.push(status),
    );

    const onCursor = vi.fn();
    const stop = client.watchOrchardMempool(onCursor);
    expect(await client.orchardMempoolRevision()).toBeNull();
    expect(subscriptions).toEqual([1]);
    const cursor = '31'.repeat(16);
    ReconnectingWebSocket.instances[0]?.onmessage?.({ data: JSON.stringify({ method: feed, params: [cursor] }) });
    expect(await client.orchardMempoolRevision()).toBe(cursor);
    expect(onCursor).toHaveBeenLastCalledWith(cursor);
    expect(subscriptions).toEqual([1]);
    ReconnectingWebSocket.instances[0]?.onclose?.();
    await vi.advanceTimersByTimeAsync(1);

    expect(ReconnectingWebSocket.instances).toHaveLength(2);
    expect(replayedStatuses).toEqual(['2'.padStart(64, '0')]);
    expect(connectionStates).toEqual([true, false, true]);
    expect(subscriptions).toEqual([1, 2]);
    expect(onCursor).toHaveBeenLastCalledWith(null);
    stop();
    subscription.unsubscribe();
    client.disconnect();
  });

  it('limits global RPC concurrency and starts timeouts only after dispatch', async () => {
    vi.useFakeTimers();

    class DelayedFakeWebSocket {
      static inFlight = 0;
      static peakInFlight = 0;

      onopen: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: (() => void) | null = null;
      onmessage: ((event: { data: string }) => void) | null = null;

      constructor(_url: string) {
        queueMicrotask(() => this.onopen?.());
      }

      send(raw: string) {
        const request = JSON.parse(raw) as { id: number; method: string };
        DelayedFakeWebSocket.inFlight += 1;
        DelayedFakeWebSocket.peakInFlight = Math.max(
          DelayedFakeWebSocket.peakInFlight,
          DelayedFakeWebSocket.inFlight,
        );
        const result =
          request.method === 'blockchain.headers.subscribe'
            ? { height: 123 }
            : request.method === 'server.version'
              ? ['Nito-ElectrumX', '1.4']
              : [];
        setTimeout(() => {
          DelayedFakeWebSocket.inFlight -= 1;
          this.onmessage?.({ data: JSON.stringify({ id: request.id, result }) });
        }, 8);
      }

      close() {
        this.onclose?.();
      }
    }

    vi.stubGlobal('WebSocket', DelayedFakeWebSocket);
    const client = new NitoElectrumClient(
      [{ host: 'benchmark.invalid', port: 50005, protocol: 'wss', priority: 1 }],
      { timeoutMs: 20, maxConcurrentRequests: 2 },
    );
    const connection = client.connect();
    await vi.runAllTimersAsync();
    await connection;
    client.resetRequestMetrics();

    const reads = Promise.all(
      Array.from({ length: 8 }, () => client.request('benchmark.read')),
    );
    await vi.runAllTimersAsync();
    await reads;

    expect(DelayedFakeWebSocket.peakInFlight).toBe(2);
    expect(client.getRequestMetrics()).toMatchObject({
      totalRequests: 8,
      successfulRequests: 8,
      failedRequests: 0,
      peakInFlight: 2,
      maxQueueDepth: 6,
    });
    client.disconnect();
  });

  it('rejects an empty server set and invalid concurrency', () => {
    expect(() => new NitoElectrumClient([])).toThrow('At least one');
    expect(
      () => new NitoElectrumClient(NITO_ELECTRUM_SERVERS, { maxConcurrentRequests: 0 }),
    ).toThrow('positive integer');
  });
});
