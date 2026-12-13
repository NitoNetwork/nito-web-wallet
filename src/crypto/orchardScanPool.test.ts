import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { OrchardBatch } from '../network/orchardCompact';
import type { ScanJob } from './orchard-scan.worker';
import { OrchardScanPool } from './orchardScanPool';
import { SCAN_MATCH_BYTES, SCAN_RECORD_BYTES, type NitoWasmCrypto } from './wasmAbi';

const children = vi.hoisted(() => ({
  send: vi.fn<(job: ScanJob, port: MessagePort) => void>(),
  stop: vi.fn(),
}));
vi.mock('./orchard-scan.worker?worker', () => ({
  default: class {
    postMessage(job: ScanJob, transfer: Transferable[]) {
      const moved = structuredClone({ job, port: transfer[0] as MessagePort }, { transfer });
      children.send(moved.job, moved.port);
    }
    terminate = children.stop;
  },
}));

const compiled = new WebAssembly.Module(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
const count = 131; // Uneven splits for both two and four lanes.
function batch(start: number, size = count): OrchardBatch {
  const actions = new Uint8Array(size * SCAN_RECORD_BYTES);
  for (let i = 0; i < size; i++) actions[i * SCAN_RECORD_BYTES] = i + 1;
  return { start, reset: !start, actions };
}

function trialDecrypt(start: number, actions: Uint8Array) {
  const rows = new Uint8Array(actions.length / SCAN_RECORD_BYTES * SCAN_MATCH_BYTES);
  for (let i = 0; i * SCAN_RECORD_BYTES < actions.length; i++) {
    rows[i * SCAN_MATCH_BYTES] = start + i;
    rows[i * SCAN_MATCH_BYTES + 4] = actions[i * SCAN_RECORD_BYTES];
  }
  return rows;
}

function reply({ start, actions }: ScanJob, port: MessagePort) {
  const rows = trialDecrypt(start, actions);
  port.postMessage(rows, [rows.buffer]);
  port.close();
}

const commit = vi.fn(({ start, actions }: OrchardBatch, matches?: Uint8Array) => {
  if (matches) expect(matches).toEqual(trialDecrypt(start, actions));
  return { related: [], result: null };
});
const readerContext = vi.fn(() => new Uint8Array(192));
const reader = { readerContext, trialDecrypt, scanBatch: commit } as unknown as NitoWasmCrypto;
let lifetime: AbortController;
let pool: OrchardScanPool;

beforeEach(() => {
  vi.stubGlobal('Worker', class {});
  children.send.mockImplementation(reply);
  lifetime = new AbortController();
  pool = new OrchardScanPool(lifetime.signal);
});

afterEach(() => {
  lifetime.abort();
  for (const [, port] of children.send.mock.calls) port.close();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('orders reversed lane results and serializes batches before committing exactly once', async () => {
  children.send.mockImplementation(() => {});
  const first = pool.scan(reader, compiled, batch(0), 4);
  const second = pool.scan(reader, compiled, batch(count), 4);
  await Promise.resolve();
  expect(children.send).toHaveBeenCalledTimes(3);
  expect(commit).not.toHaveBeenCalled();
  children.send.mockImplementation(reply);
  for (const args of children.send.mock.calls.slice().reverse()) reply(...args);
  await Promise.all([first, second]);
  expect(commit.mock.calls.map(([input]) => input.start)).toEqual([0, count]);
  expect(readerContext).toHaveBeenCalledTimes(3);
  for (const [, rows] of commit.mock.calls) expect(rows?.every(value => !value)).toBe(true);
});

it('parallelizes the initial 32 actions even before adaptive sizing, then runs tiny tails locally', async () => {
  await pool.scan(reader, compiled, batch(0, 32), 4);
  expect(commit.mock.calls[0][1]).toBeInstanceOf(Uint8Array);
  await pool.scan(reader, compiled, batch(32, 8), 4);
  expect(commit.mock.calls[1][1]).toBeUndefined();
});

it('drops excess workers when the thread limit falls, counting the local reader', async () => {
  await pool.scan(reader, compiled, batch(0), 4);
  await pool.scan(reader, compiled, batch(count), 2);
  expect(children.stop).toHaveBeenCalledTimes(2);
  await pool.scan(reader, compiled, batch(2 * count), 1);
  expect(children.stop).toHaveBeenCalledTimes(3);
  expect(children.send).toHaveBeenCalledTimes(4);
  expect(commit.mock.calls[2][1]).toBeUndefined();
});

it('discards partial matches and falls back once on the intact batch if a lane fails', async () => {
  children.send.mockImplementationOnce((_, port) => port.postMessage(new Uint8Array(1)));
  const input = batch(0);
  await pool.scan(reader, compiled, input, 4);
  expect(children.stop).toHaveBeenCalledTimes(3);
  expect(commit).toHaveBeenCalledExactlyOnceWith(input, undefined);
  expect(input.actions).toEqual(batch(0).actions);
});

it('aborts in-flight and queued scans without committing or retrying after logout', async () => {
  children.send.mockImplementation(() => {});
  const scans = [pool.scan(reader, compiled, batch(0), 4), pool.scan(reader, compiled, batch(count), 4)];
  await Promise.resolve();
  expect(children.send).toHaveBeenCalledTimes(3);
  lifetime.abort();
  for (const scan of scans) await expect(scan).rejects.toMatchObject({ name: 'AbortError' });
  expect(children.stop).toHaveBeenCalledTimes(3);
  expect(commit).not.toHaveBeenCalled();
});

it('never retries a commit that failed root verification', async () => {
  commit.mockImplementationOnce(() => { throw new Error('Invalid root'); });
  await expect(pool.scan(reader, compiled, batch(0), 4)).rejects.toThrow('Invalid root');
  expect(commit).toHaveBeenCalledOnce();
  expect(commit.mock.calls[0][1]).toBeInstanceOf(Uint8Array);
  expect(children.stop).toHaveBeenCalledTimes(3);
});
