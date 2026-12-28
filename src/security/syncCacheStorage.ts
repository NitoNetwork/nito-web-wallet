import type { SealedBytes } from '../crypto/secretVault';

// The only durable wallet data store. Its API accepts sealed bytes and random
// revisions only. No fallback to a less protected storage mechanism.
const DB = 'nito-wallet.sync.v1';
const STORE = 'records';
const GRANT = '!grant';
const TIMEOUT = 6_000;
export type CacheSection = 't' | 'o';
export type CacheRecord = SealedBytes & { id: string };
export type CacheWrite = {
  head: CacheRecord;
  previous: string;
  add?: CacheRecord[];
  discard?: string[] | 'all';
};

function failed() {
  return new Error('Local sync storage unavailable.');
}

function guard(store: IDBObjectStore, action: () => void) {
  return () => {
    try {
      action();
    } catch {
      store.transaction.abort();
    }
  };
}

function transaction<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore, finish: (value: T) => void) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const request = globalThis.indexedDB.open(DB, 1);
    let expired = false;
    let tx: IDBTransaction | undefined;
    const fail = () => {
      expired = true;
      clearTimeout(timer);
      reject(failed());
    };
    const timer = setTimeout(() => {
      fail();
      try {
        tx?.abort();
      } catch {
        /* Already closed. */
      }
    }, TIMEOUT);
    request.onerror = request.onblocked = fail;
    request.onupgradeneeded = () => {
      if (expired) request.transaction?.abort();
      else request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => {
      const db = request.result;
      try {
        if (expired) return;
        tx = db.transaction(STORE, mode);
        let done = false;
        let result: T;
        tx.oncomplete = () => {
          clearTimeout(timer);
          if (done) resolve(result);
          else fail();
        };
        tx.onabort = fail;
        operation(tx.objectStore(STORE), (value) => {
          result = value;
          done = true;
        });
      } catch {
        fail();
        tx?.abort();
      } finally {
        db.close();
      }
    };
  });
}

// This random public value is a salt and revocation token, never a secret.
export function allowSyncStorage() {
  return transaction<string>('readwrite', (store, finish) => {
    const read = store.get(GRANT);
    read.onsuccess = guard(store, () => {
      const existing: unknown = read.result;
      const grant =
        typeof existing === 'string' && /^[a-f0-9-]{36}$/u.test(existing)
          ? existing
          : crypto.randomUUID();
      store.put(grant, GRANT);
      finish(grant);
    });
  });
}

export function forgetSyncStorage() {
  return transaction<void>('readwrite', (store, finish) => {
    store.clear();
    finish();
  });
}

function sealed({ iv, ciphertext, id }: CacheRecord): CacheRecord {
  if (
    !(iv instanceof Uint8Array) ||
    iv.length !== 12 ||
    !(ciphertext instanceof Uint8Array) ||
    ciphertext.length < 16 ||
    ciphertext.length > 16 * 1024 * 1024 + 16 ||
    !/^[a-f0-9-]{36}$/u.test(id)
  )
    throw failed();
  return { id, iv, ciphertext };
}

export class SyncStorage {
  constructor(
    private readonly grant: string,
    private readonly slot: string,
  ) {
    if (!/^[a-f0-9-]{36}$/u.test(grant) || !/^[a-f0-9]{32}$/u.test(slot))
      throw failed();
  }

  private run<T>(
    write: boolean,
    operation: (store: IDBObjectStore, finish: (value: T) => void) => void,
  ) {
    return transaction<T>(write ? 'readwrite' : 'readonly', (store, finish) => {
      const token = store.get(GRANT);
      token.onsuccess = guard(store, () => {
        if (token.result !== this.grant) return store.transaction.abort();
        operation(store, finish);
      });
    });
  }

  private prefix(section: CacheSection) {
    return `${this.slot}/${section}/`;
  }

  read(section: CacheSection, ids: string[]) {
    return this.run<(CacheRecord | undefined)[]>(false, (store, finish) => {
      const rows: (CacheRecord | undefined)[] = [];
      ids.forEach((id, i) => {
        const get = store.get(this.prefix(section) + id);
        get.onsuccess = () => {
          rows[i] = get.result;
        };
      });
      finish(rows);
    });
  }

  // Never publish a partial checkpoint or let a stale tab restore a removed
  // wallet. The grant check, revision check, writes and eviction are atomic.
  commit(section: CacheSection, change: CacheWrite) {
    const prefix = this.prefix(section);
    return this.run<void>(true, (store, finish) => {
      const get = store.get(prefix);
      get.onsuccess = guard(store, () => {
        if ((get.result?.id ?? '') !== change.previous)
          return store.transaction.abort();
        if (change.discard === 'all')
          store.delete(IDBKeyRange.bound(prefix, prefix + '~'));
        else for (const id of change.discard ?? []) store.delete(prefix + id);
        for (const row of change.add ?? [])
          store.add(sealed(row), prefix + row.id);
        store.put(sealed(change.head), prefix);
        finish();
      });
    });
  }

  reset() {
    return this.run<void>(true, (store, finish) => {
      for (const section of ['o', 't'] as const) {
        const prefix = this.prefix(section);
        store.delete(IDBKeyRange.bound(prefix, prefix + '~'));
        store.put({ id: crypto.randomUUID() }, prefix);
      }
      finish();
    });
  }
}
