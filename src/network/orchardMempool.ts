import { bytesToHex } from '@noble/hashes/utils.js';
import type { OrchardCompactAction } from './orchardCompact';

export const MEMPOOL = 'blockchain.nito.private.v2.mempool.';
export const validRevision = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{32}$/u.test(value);

type Reader = {
  request<T>(method: string, params?: unknown[]): Promise<T>;
  orchardMempoolRevision?(): Promise<string | null>;
};
export type PendingOrchardNote = Readonly<{ txid: string; actionIndex: number; valueSats: bigint }>;
type Effects = { notes: PendingOrchardNote[]; nullifiers: string[] };
type Scan = (actions: OrchardCompactAction[]) => Promise<{ index: number; valueSats: string }[]>;
type Page = { revision: string; latest: string; next: number | null; sample: number; tip: string; rows: unknown[] };

function invalid(): never { throw new Error('Invalid Orchard mempool page'); }
const hash = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/u.test(v);

export class OrchardMempoolView {
  sample = 0;
  private cursor?: string;
  get revision() { return this.cursor; }
  private tip?: string;
  private actionCount = 0;
  private records = new Map<string, Effects>();

  async update(client: Reader, tip: string, scan: Scan, signal: AbortSignal, refreshSample = false) {
    signal.throwIfAborted();
    const wanted = await client.orchardMempoolRevision?.();
    if (!wanted) return undefined;
    if (!refreshSample && this.revision === wanted && this.tip === tip) return this.records;
    let after = this.revision;
    let next = new Map(this.records);
    let actionCount = this.actionCount;
    let reset = false;
    for (;;) {
      let target: string | undefined;
      let targetTip: string | undefined;
      let page = 0;
      let reply: Page;
      for (;;) {
        signal.throwIfAborted();
        try {
          reply = await client.request<Page>(MEMPOOL + 'read', [after ?? null, target ?? null, page]);
        } catch (error) {
          if (!reset && error instanceof Error && error.message.includes('cursor expired')) {
            reset = true;
            after = undefined;
            next = new Map();
            actionCount = 0;
            break;
          }
          throw error;
        }
        if (!reply || !validRevision(reply.revision) || !validRevision(reply.latest) ||
            !Number.isSafeInteger(reply.sample) || reply.sample < 1 || !hash(reply.tip) || (target && (target !== reply.revision || targetTip !== reply.tip)) ||
            (reply.next !== null && reply.next !== page + 1) ||
            !Array.isArray(reply.rows) || reply.rows.length > 640 || page > 512) invalid();
        target = reply.revision;
        targetTip = reply.tip;
        const actions: OrchardCompactAction[] = [];
        const owners: { effects: Effects; txid: string; actionIndex: number }[] = [];
        for (const row of reply.rows) {
          if (!Array.isArray(row) || row.length !== 2 || !hash(row[0])) invalid();
          const [txid, payload] = row;
          if (payload === null && after) {
            actionCount -= next.get(txid)?.nullifiers.length ?? 0;
            next.delete(txid);
            continue;
          }
          if (typeof payload !== 'string' || payload.length > 9900 || next.has(txid)) invalid();
          const bytes = Uint8Array.from(atob(payload), ch => ch.charCodeAt(0));
          if (!bytes.length || bytes.length % 148 || bytes.length > 50 * 148) invalid();
          const item: Effects = { notes: [], nullifiers: [] };
          for (let off = 0; off < bytes.length; off += 148) {
            const field = (a: number, b: number) => bytesToHex(bytes.subarray(off + a, off + b));
            const nullifier = field(0, 32);
            actions.push({ position: actions.length, nullifier, cmx: field(32, 64),
              ephemeralKey: field(64, 96), compactCiphertext: field(96, 148) });
            item.nullifiers.push(nullifier);
            owners.push({ effects: item, txid, actionIndex: off / 148 });
          }
          next.set(txid, item);
          actionCount += item.nullifiers.length;
          if (actions.length > 320 || actionCount > 45000 || next.size > 40000) invalid();
        }
        if (actions.length) {
          for (const note of await scan(actions)) {
            const owner = owners[note.index];
            if (!Number.isSafeInteger(note.index) || !owner) invalid();
            const valueSats = BigInt(note.valueSats);
            if (valueSats > BigInt(0)) {
              owner.effects.notes.push({ txid: owner.txid, actionIndex: owner.actionIndex, valueSats });
            }
          }
        }
        if (reply.next === null) {
          if (reply.revision === after && after !== reply.latest) invalid();
          after = reply.revision;
          if (reply.latest === after) {
            signal.throwIfAborted();
            if (reply.tip !== tip) return undefined;
            this.records = next;
            this.actionCount = actionCount;
            this.cursor = after;
            this.tip = tip;
            this.sample = reply.sample;
            return next;
          }
          break;
        }
        page = reply.next;
      }
    }
  }
}
