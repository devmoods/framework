/**
 * Where a sync client keeps its copy of each space. Any method may return a
 * promise. A store whose `get` answers at once, like `localStorage`, has the
 * rows ready on the first render.
 */
export interface SyncStore {
  /**
   * The value stored for a space, or undefined if there is none. Return a
   * copy: the client changes it before it calls `set`.
   */
  get(spaceId: string): unknown;
  /** Stores a value of plain objects, arrays, strings, numbers, booleans and null. */
  set(spaceId: string, value: unknown): void | Promise<void>;
  delete(spaceId: string): void | Promise<void>;
  /** The IDs of the stored spaces. */
  keys(): string[] | Promise<string[]>;
  /**
   * Calls `listener` when a space is changed somewhere else, e.g. in another
   * tab: with its ID, or without one when any space may have changed.
   * Return a function that stops it: the client calls it when it is closed.
   */
  subscribe?(listener: (spaceId?: string) => void): void | (() => void);
  /**
   * Lets go of what the store keeps open, e.g. a database connection. The
   * client calls it when it is closed. A store that is used after opens it
   * again.
   */
  close?(): void | Promise<void>;
}

/**
 * Keeps each space as JSON under `<name>:sync:<spaceId>` in `localStorage`.
 * It holds a few MB, and every edit writes the whole space again.
 */
export function localStorageStore(name: string): SyncStore {
  const prefix = `${name}:sync:`;
  return {
    get(spaceId) {
      const raw = localStorage.getItem(prefix + spaceId);
      if (raw === null) {
        return undefined;
      }
      try {
        return JSON.parse(raw);
      } catch {
        // A broken copy. The client pulls it again.
        return {};
      }
    },
    set: (spaceId, value) =>
      localStorage.setItem(prefix + spaceId, JSON.stringify(value)),
    delete: (spaceId) => localStorage.removeItem(prefix + spaceId),
    keys() {
      const spaceIds: string[] = [];

      for (let index = 0; index < localStorage.length; index++) {
        const key = localStorage.key(index);
        if (key?.startsWith(prefix)) {
          spaceIds.push(key.slice(prefix.length));
        }
      }
      return spaceIds;
    },
    subscribe(listener) {
      if (typeof window === 'undefined') {
        return undefined;
      }
      // Another tab wrote, or cleared all of local storage (key is null).
      const onStorage = ({ key, storageArea }: StorageEvent) => {
        if (storageArea && storageArea !== localStorage) {
          return;
        }
        if (key === null) {
          listener();
        } else if (key.startsWith(prefix)) {
          listener(key.slice(prefix.length));
        }
      };
      window.addEventListener('storage', onStorage);
      return () => window.removeEventListener('storage', onStorage);
    },
  };
}

/**
 * Keeps each space in the IndexedDB database `<name>:sync`. It holds far more
 * than `localStorage` and doesn't block the page while it reads and writes.
 * Other tabs hear of writes over a `BroadcastChannel` of the same name.
 */
export function indexedDBStore(name: string): SyncStore {
  const database = `${name}:sync`;
  const table = 'spaces';
  let opened: Promise<IDBDatabase> | undefined;
  /** Open while anyone listens, so a store shared by clients keeps it. */
  let channel: BroadcastChannel | undefined;
  const listeners = new Set<(spaceId?: string) => void>();

  function open() {
    if (!opened) {
      const promise = new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open(database, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(table);
        request.onsuccess = () => {
          const db = request.result;
          // Another tab deletes the database, or the browser closes it, e.g.
          // when site data is cleared: open it again on the next read.
          db.onversionchange = db.onclose = () => {
            db.close();
            if (opened === promise) {
              opened = undefined;
            }
          };
          resolve(db);
        };
        request.onerror = () => reject(request.error);
      }).catch((error: unknown) => {
        opened = undefined;
        throw error;
      });
      opened = promise;
    }
    return opened;
  }

  async function run<T>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<T>,
  ): Promise<T> {
    const attempt = async () => {
      const db = await open();
      return new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(table, mode);
        const request = action(transaction.objectStore(table));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () =>
          reject(
            transaction.error ?? new Error('IndexedDB transaction aborted'),
          );
      });
    };
    try {
      return await attempt();
    } catch (error) {
      // Safari/WebKit can close an idle connection before `onclose` fires,
      // leaving `opened` pointing at a closing DB. Reopen and retry once.
      if ((error as { name?: string } | null)?.name === 'InvalidStateError') {
        opened = undefined;
        return attempt();
      }
      throw error;
    }
  }

  const supported = () => typeof BroadcastChannel !== 'undefined';

  function broadcast(spaceId: string) {
    if (channel) {
      channel.postMessage(spaceId);
    } else if (supported()) {
      // Nobody listens here: tell the other tabs without keeping it open.
      const once = new BroadcastChannel(database);
      once.postMessage(spaceId);
      once.close();
    }
  }

  return {
    get: (spaceId) => run('readonly', (store) => store.get(spaceId)),
    async set(spaceId, value) {
      await run('readwrite', (store) => store.put(value, spaceId));
      broadcast(spaceId);
    },
    async delete(spaceId) {
      await run('readwrite', (store) => store.delete(spaceId));
      broadcast(spaceId);
    },
    keys: () =>
      run('readonly', (store) => store.getAllKeys()) as Promise<string[]>,
    subscribe(listener) {
      if (!supported()) {
        return undefined;
      }
      if (!channel) {
        channel = new BroadcastChannel(database);
        channel.onmessage = (event: MessageEvent<string>) => {
          for (const each of listeners) {
            try {
              each(event.data);
            } catch (error) {
              // Reported as from an event listener, and the others still run.
              queueMicrotask(() => {
                throw error;
              });
            }
          }
        };
      }
      // Its own function, so the same listener twice is stopped one by one.
      const own = (spaceId?: string) => listener(spaceId);
      listeners.add(own);
      return () => {
        listeners.delete(own);
        if (listeners.size === 0) {
          channel?.close();
          channel = undefined;
        }
      };
    },
    async close() {
      // The channel is closed when the last listener stops.
      const db = opened;
      opened = undefined;
      // Transactions that are going on still finish.
      (await db?.catch(() => undefined))?.close();
    },
  };
}
