import { describe, expect, it, vi } from 'vitest';

import { CryptoWorkerClient, type WorkerLike } from './cryptoWorkerClient';
import { NitoCryptoError } from './wasmAbi';
import { setOrchardThreadLimit } from './orchardThreadSettings';

type Listener = (event: { data?: unknown }) => void;

class MockWorker {
  readonly messages: unknown[] = [];

  terminateCount = 0;

  private readonly listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  postMessage(message: unknown): void {
    this.messages.push(message);
  }

  terminate(): void {
    this.terminateCount += 1;
  }

  emit(type: string, data?: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener({ data });
  }
}

function asWorkerLike(worker: MockWorker): WorkerLike {
  return worker as unknown as WorkerLike;
}

describe('CryptoWorkerClient', () => {
  it('transfers packed actions with the current proof limit on every batch', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
    const worker = new MockWorker();
    const send = vi.spyOn(worker, 'postMessage');
    const client = new CryptoWorkerClient(() => asWorkerLike(worker));
    try {
      for (const limit of [2, 4, 1]) {
        setOrchardThreadLimit(limit);
        const command = { type: 'scanOrchardBatch', sessionId: 'session', start: 0,
          reset: true, actions: new Uint8Array(148 * 64) } as const;
        const pending = client.request(command);
        const { id } = worker.messages.at(-1) as { id: string };
        expect(send).toHaveBeenLastCalledWith({ id, command, proofThreads: limit }, [command.actions.buffer]);
        worker.emit('message', { id, ok: true, result: { related: [], result: null } });
        await pending;
      }
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });

  it('allows changing the proof limit during reader setup and resets it at logout', async () => {
    vi.stubGlobal('crossOriginIsolated', true);
    vi.stubGlobal('navigator', { hardwareConcurrency: 8 });
    const worker = new MockWorker();
    const client = new CryptoWorkerClient(() => asWorkerLike(worker));
    const setup = { type: 'prepareNetworkSession', sessionId: 'session', orchardEnabled: true } as const;
    const command = { type: 'openConsolidationProvers', sessionId: 'session', group: 'test' } as const;
    try {
      const preparing = client.request(setup);
      const sentSetup = worker.messages[0] as { id: string };
      expect(sentSetup).toEqual({ id: expect.any(String), command: setup });
      setOrchardThreadLimit(3);
      worker.emit('message', { id: sentSetup.id, ok: true, result: null });
      await preparing;
      for (const expected of [3, 8]) {
        const pending = client.request(command);
        const sent = worker.messages.at(-1) as { id: string };
        expect(sent).toEqual({ id: expect.any(String), command, proofThreads: expected });
        worker.emit('message', { id: sent.id, ok: true, result: false });
        await pending;
        client.dispose();
      }
    } finally {
      client.dispose();
      vi.unstubAllGlobals();
    }
  });
  it('correlates successful responses without exposing transport details', async () => {
    const worker = new MockWorker();
    const client = new CryptoWorkerClient(() => asWorkerLike(worker));
    const resultPromise = client.request({ type: 'health' });
    const request = worker.messages[0] as { id: string };
    worker.emit('message', {
      id: request.id,
      ok: true,
      result: {
        abiVersion: 1,
        orchard: true,
        sources: ['bip39-hd', 'single-private-key', 'email-credentials'],
        scriptTypes: ['p2pkh', 'p2sh-p2wpkh', 'p2wpkh', 'p2tr'],
        maxDerivationIndex: 9_999,
      },
    });

    await expect(resultPromise).resolves.toMatchObject({
      abiVersion: 1,
      orchard: true,
    });
    client.dispose();
  });

  it('delivers only valid proof milestones to their pending request until the final response', async () => {
    const worker = new MockWorker();
    const client = new CryptoWorkerClient(() => asWorkerLike(worker));
    const progress = vi.fn();
    const pending = client.request({ type: 'health' }, progress);
    const { id } = worker.messages[0] as { id: string };
    for (const percent of [-1, 12.5, 101, '80']) worker.emit('message', { id, percent });
    worker.emit('message', { id: 'another-request', percent: 40 });
    worker.emit('message', { id, percent: 37 });
    worker.emit('message', { id, percent: 100 });
    worker.emit('message', { id, ok: true, result: { abiVersion: 1 } });
    worker.emit('message', { id, percent: 83 });
    expect(progress.mock.calls).toEqual([[37], [100]]);
    await expect(pending).resolves.toEqual({ abiVersion: 1 });
    client.dispose();
  });

  it('turns structured worker failures into typed crypto errors', async () => {
    const worker = new MockWorker();
    const client = new CryptoWorkerClient(() => asWorkerLike(worker));
    const resultPromise = client.request({
      type: 'importPrivateKey',
      privateKey: 'invalid',
    });
    const request = worker.messages[0] as { id: string };
    worker.emit('message', {
      id: request.id,
      ok: false,
      error: { code: 'INVALID_PRIVATE_KEY', message: 'Invalid private key.' },
    });

    await expect(resultPromise).rejects.toMatchObject({
      name: 'NitoCryptoError',
      code: 'INVALID_PRIVATE_KEY',
    } satisfies Partial<NitoCryptoError>);
    client.dispose();
  });

  it('terminates the worker immediately when the session is disposed', () => {
    const worker = new MockWorker();
    const client = new CryptoWorkerClient(() => asWorkerLike(worker));
    void client.request({ type: 'health' }).catch(() => undefined);
    client.dispose();

    expect(worker.terminateCount).toBe(1);
  });

  it('fails closed when a worker request times out', async () => {
    vi.useFakeTimers();
    try {
      const workers = [new MockWorker(), new MockWorker()];
      let workerIndex = 0;
      const client = new CryptoWorkerClient(
        () => asWorkerLike(workers[workerIndex++]!),
        10,
      );
      const firstPromise = client.request({ type: 'health' });
      const secondPromise = client.request({ type: 'health' });
      const firstRejection = expect(firstPromise).rejects.toMatchObject({
        code: 'CRYPTO_WORKER_TIMEOUT',
      });
      const secondRejection = expect(secondPromise).rejects.toMatchObject({
        code: 'CRYPTO_WORKER_TIMEOUT',
      });
      await vi.advanceTimersByTimeAsync(11);
      await Promise.all([firstRejection, secondRejection]);

      expect(workers[0]!.terminateCount).toBe(1);

      const recoveryPromise = client.request({ type: 'health' });
      const recoveryRequest = workers[1]!.messages[0] as { id: string };
      workers[1]!.emit('message', {
        id: recoveryRequest.id,
        ok: true,
        result: {
          abiVersion: 1,
          orchard: true,
          sources: ['bip39-hd', 'single-private-key', 'email-credentials'],
          scriptTypes: ['p2pkh', 'p2sh-p2wpkh', 'p2wpkh', 'p2tr'],
          maxDerivationIndex: 9_999,
        },
      });
      await expect(recoveryPromise).resolves.toMatchObject({ abiVersion: 1 });
      client.dispose();
      expect(workers[1]!.terminateCount).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
