import {
  type Operation,
  type PullResponse,
  type PushResponse,
  type Row,
  type SyncEvent,
} from './index.js';

import { localStorageStore, type SyncStore } from './store.js';

export type * from './index.js';
export { indexedDBStore, localStorageStore, type SyncStore } from './store.js';

/** Entity names mapped to row types, as inferred by `InferEntities`. */
export type Entities<E> = { [K in keyof E]: Row };

export type SyncStatus = 'offline' | 'error' | 'syncing' | 'pending' | 'synced';

export interface SpaceStatus {
  status: SyncStatus;
  /** Local edits the server has not confirmed yet. */
  pending: number;
  /** A pull has completed on this device, so an empty space really is empty. */
  pulled: boolean;
  /**
   * The space has been read from the store. Until then it is empty, and
   * `pending` is 0. Always true with a store that answers at once.
   */
  loaded: boolean;
}

export class SyncHttpError extends Error {
  status: number;

  constructor(status: number) {
    super(`Sync request failed with status ${status}`);
    this.name = 'SyncHttpError';
    this.status = status;
  }
}

export interface SyncClientOptions {
  /** Names the local data and locks. Use the app's name. */
  name: string;
  /** Where the server's sync router is mounted, e.g. `/api/v1/sync`. */
  url: string;
  /**
   * Bump to make this device drop its copy of the data and pull it again,
   * e.g. when the app starts using a new field. Pending edits are kept.
   */
  version?: number;
  /** Listen for changes over server-sent events. Defaults to true. */
  events?: boolean;
  /**
   * Where the copy of each space is kept on the device. Defaults to
   * `localStorageStore(name)`. Use `indexedDBStore(name)` for more data.
   */
  store?: SyncStore;
  /** Replaces `fetch`, e.g. to add headers. */
  fetch?: typeof fetch;
  /** A sync failed. It is retried later. Defaults to `console.error`. */
  onError?: (error: unknown, spaceId: string) => void;
  /**
   * The server refused an operation, so it was dropped. Defaults to
   * `console.error`.
   */
  onReject?: (operation: Operation, reason: string, spaceId: string) => void;
  /**
   * Brings in spaces stored some other way, e.g. by an older version of the
   * app, so a device keeps its data and unsent edits across the upgrade.
   */
  migrate?: {
    /** The space as stored elsewhere, or undefined. Must not change anything. */
    read: (
      spaceId: string,
    ) => ImportedSpace | undefined | Promise<ImportedSpace | undefined>;
    /**
     * The space is saved in this client's store, or cleared: remove the old
     * copy.
     */
    remove: (spaceId: string) => void | Promise<void>;
    /**
     * The spaces stored elsewhere, so that `clear` removes them and
     * `syncPending` sends their edits before they are brought in.
     */
    keys?: () => string[] | Promise<string[]>;
  };
}

/** A space stored some other way. See `migrate`. */
export interface ImportedSpace {
  /**
   * The server revision `rows` are at, if it is one of this server's
   * revisions. Leave it out otherwise: the first pull then replaces the rows.
   */
  cursor?: number;
  pulled?: boolean;
  /** Rows per entity, as the server last sent them. */
  rows?: { [entity: string]: Row[] };
  /**
   * Edits the server hasn't confirmed, oldest first. Keep their operation
   * IDs: the server skips the ones it has applied already. Edits that show up
   * after the space was brought in are added too.
   */
  outbox?: Operation[];
}

type Insert<T extends Row> = Omit<T, 'id'> & { id?: string };
type Patch<T extends Row> = Partial<Omit<T, 'id'>>;

/** Edits applied together, in one write to the store. */
export interface Transaction<E extends Entities<E>> {
  /** Creates a row. Without an ID, it gets a random UUID. */
  insert<K extends keyof E & string>(entity: K, data: Insert<E[K]>): E[K];
  /** Changes some fields of a row. Returns undefined if there's no such row. */
  update<K extends keyof E & string>(
    entity: K,
    id: string,
    patch: Patch<E[K]>,
  ): E[K] | undefined;
  delete<K extends keyof E & string>(entity: K, id: string): void;
  get<K extends keyof E & string>(entity: K, id: string): E[K] | undefined;
  rows<K extends keyof E & string>(entity: K): E[K][];
}

type Pending = Operation & {
  /** Set once the server has applied it, at or before this revision. */
  revision?: number;
  /**
   * It was in a push, so later edits are not merged into it: that push may
   * reach the server after theirs, and undo them.
   */
  sent?: true;
};

interface Tables {
  [entity: string]: { [id: string]: Row };
}

interface LocalState {
  version: number;
  /**
   * A random ID, new when the space is stored again after `clear`. Tells a
   * sync in any tab that the copy it works on is gone.
   */
  copy?: string;
  epoch?: number;
  /** The last revision pulled. `rows` is the server's state at it. */
  cursor: number;
  pulled: boolean;
  rows: Tables;
  /** Local edits, applied on top of `rows`, until a pull includes them. */
  outbox: Pending[];
}

/** The server position last read from the store. */
interface Position {
  cursor: number;
  epoch?: number;
}

/** A sync of a space that is going on. */
interface Run {
  spaceId: string;
  /** The copy of the space that it syncs. */
  copy?: string;
  /** Another sync was asked for meanwhile. */
  again: boolean;
  /** Highest revision announced over SSE during this round. */
  wantRevision: number;
  /** Aborted when the space is cleared. The run does nothing after that. */
  controller: AbortController;
  task: Promise<void>;
}

const pushBatchSize = 50;
// Well under the 100 kB that Express accepts by default.
const pushBatchBytes = 64 * 1024;
const scheduleDelay = 400;
const pollInterval = 30_000;
const requestTimeout = 15_000;
// The server sends a heartbeat every 15 s. A proxy can keep a dead connection
// open (Vite's dev proxy does when the API restarts), so a stream that has
// been silent for this long is treated as dropped.
const silenceTimeout = 35_000;
// The browser retries a dropped stream by itself, but gives up for good when
// a reconnect gets an error response (e.g. a 502 while the server is down).
const reconnectDelay = (failures: number) =>
  Math.min(5_000 * 2 ** failures, 15_000);

const noRows: never[] = [];

type MaybePromise<T> = T | Promise<T>;

const isPromise = <T>(value: MaybePromise<T>): value is Promise<T> =>
  typeof (value as Promise<T> | undefined)?.then === 'function';

/**
 * Calls `next` with the value, at once unless it is a promise. So a store
 * that answers at once, like `localStorage`, keeps everything synchronous.
 */
const then = <T, U>(
  value: MaybePromise<T>,
  next: (value: T) => MaybePromise<U>,
): MaybePromise<U> => (isPromise(value) ? value.then(next) : next(value));

const all = (values: MaybePromise<unknown>[]) =>
  values.some(isPromise) ? Promise.all(values) : undefined;

/** `crypto.randomUUID` needs HTTPS or localhost. This works over plain HTTP too. */
function randomId() {
  if (crypto.randomUUID) {
    return crypto.randomUUID();
  }
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'));
  return [
    hex.slice(0, 4),
    hex.slice(4, 6),
    hex.slice(6, 8),
    hex.slice(8, 10),
    hex.slice(10),
  ]
    .map((part) => part.join(''))
    .join('-');
}

/** Worth trying again by itself: the network, or the server having trouble. */
const isTransient = (error: unknown) =>
  !(error instanceof SyncHttpError) ||
  error.status >= 500 ||
  error.status === 408 ||
  error.status === 429;

/** The user may not write to the space, but may still be allowed to read it. */
const isForbidden = (error: unknown) =>
  error instanceof SyncHttpError && error.status === 403;

/** Combines two abort signals, falling back when `AbortSignal.any` is absent (Safari < 17.4). */
function combineSignals(
  a: AbortSignal,
  b: AbortSignal,
): { signal: AbortSignal; cleanup?: () => void } {
  if (typeof AbortSignal.any === 'function') {
    return { signal: AbortSignal.any([a, b]) };
  }
  const combined = new AbortController();
  const abort = (event: Event) =>
    combined.abort((event.target as AbortSignal).reason);
  a.addEventListener('abort', abort, { once: true });
  b.addEventListener('abort', abort, { once: true });
  return {
    signal: combined.signal,
    cleanup() {
      a.removeEventListener('abort', abort);
      b.removeEventListener('abort', abort);
    },
  };
}

const isOffline = () =>
  typeof navigator !== 'undefined' && navigator.onLine === false;

const isOperation = (value: unknown): value is Operation => {
  const op = value as Partial<Operation> | null;
  if (
    typeof op?.operationId !== 'string' ||
    typeof op.entity !== 'string' ||
    typeof op.id !== 'string'
  ) {
    return false;
  }
  if (op.op === 'delete') {
    return true;
  }
  if (op.op !== 'insert' && op.op !== 'update') {
    return false;
  }
  const data = (op as { data?: unknown }).data;
  return typeof data === 'object' && data !== null && !Array.isArray(data);
};

function stripUndefined(data: Record<string, unknown>) {
  const clean: Record<string, unknown> = {};

  for (const [key, value] of Object.entries(data)) {
    if (value !== undefined) {
      clean[key] = value;
    }
  }
  return clean;
}

const getTable = (tables: Tables, entity: string) =>
  Object.hasOwn(tables, entity) ? tables[entity] : undefined;

const getRow = (table: Tables[string] | undefined, id: string) =>
  table && Object.hasOwn(table, id) ? table[id] : undefined;

function applyLocal(table: Tables[string], operation: Operation) {
  const current = getRow(table, operation.id);
  if (operation.op === 'delete') {
    delete table[operation.id];
  } else if (operation.op === 'insert' || current) {
    table[operation.id] = {
      ...current,
      ...stripUndefined(operation.data),
      id: operation.id,
    };
  }
}

function groupEdits(outbox: Operation[]) {
  const groups = new Map<string, Operation[]>();

  for (const edit of outbox) {
    const edits = groups.get(edit.entity);
    if (edits) {
      edits.push(edit);
    } else {
      groups.set(edit.entity, [edit]);
    }
  }
  return groups;
}

/** The rows with the outbox applied. Shares unchanged tables with `rows`. */
function createView(rows: Tables) {
  const tables: Tables = { ...rows };
  const copied = new Set<string>();
  const apply = (operation: Operation) => {
    if (!copied.has(operation.entity)) {
      tables[operation.entity] = { ...getTable(tables, operation.entity) };
      copied.add(operation.entity);
    }
    applyLocal(tables[operation.entity], operation);
  };
  return { tables, apply };
}

/**
 * For `migrate`: brings in the spaces another store holds, e.g. when moving
 * from `localStorageStore` to `indexedDBStore`. The rows show at once, unsent
 * edits are kept, and each space is pulled again once.
 */
export function fromStore(
  store: SyncStore,
): NonNullable<SyncClientOptions['migrate']> {
  return {
    read: (spaceId) =>
      then(store.get(spaceId), (stored): ImportedSpace | undefined => {
        if (stored === undefined) {
          return undefined;
        }
        const state: Partial<LocalState> = Object(stored);
        return {
          pulled: state.pulled === true,
          rows: Object.fromEntries(
            Object.entries(Object(state.rows)).map(([entity, table]) => [
              entity,
              Object.values(Object(table)),
            ]),
          ),
          outbox: Array.isArray(state.outbox) ? state.outbox : [],
        };
      }),
    remove: (spaceId) => store.delete(spaceId),
    keys: () => store.keys(),
  };
}

/**
 * Keeps local copies of spaces in sync with the server. Reads and writes are
 * local and instant; edits are pushed in the background, and changes from
 * others are pulled when the server announces them.
 */
export function createSyncClient<E extends Entities<E>>({
  name,
  url,
  version = 1,
  events = true,
  store = localStorageStore(name),
  fetch: customFetch,
  migrate,
  // oxlint-disable-next-line no-console
  onError = (error) => console.error('Failed to sync:', error),
  onReject = (operation, reason) =>
    // oxlint-disable-next-line no-console
    console.error('The server refused a change:', reason, operation),
}: SyncClientOptions) {
  const baseUrl = url.replace(/\/+$/, '');
  const lockPrefix = `${name}:sync:`;

  interface Entry {
    state: LocalState;
    view?: { tables: Tables; unread: Map<string, Operation[]> };
    arrays: Map<string, Row[]>;
    pending?: { length: number; count: number };
  }
  /** The spaces as stored, once read. */
  const entries = new Map<string, Entry>();
  /** Reads from a store that answers with promises, still going on. */
  const loads = new Map<string, Promise<Entry>>();
  const statuses = new Map<string, SpaceStatus>();
  const listeners = new Map<string, Set<() => void>>();
  const localLocks = new Map<string, Promise<void>>();
  const running = new Map<string, Run>();
  const failed = new Set<string>();
  /** Failed spaces where trying again by itself may help. */
  const transient = new Set<string>();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const connections = new Map<string, { count: number; close: () => void }>();
  const importing = new Set<string>();
  /** Set by `close`: nothing more is sent or pulled. */
  let closed = false;
  let closing: Promise<void> | undefined;

  function notify(spaceId: string) {
    listeners.get(spaceId)?.forEach((listener) => listener());
  }

  function subscribe(spaceId: string, listener: () => void) {
    const set = listeners.get(spaceId) ?? new Set();
    listeners.set(spaceId, set.add(listener));
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        listeners.delete(spaceId);
      }
    };
  }

  const isTracked = (spaceId: string) =>
    entries.has(spaceId) ||
    loads.has(spaceId) ||
    running.has(spaceId) ||
    listeners.has(spaceId);

  // Another tab wrote a space, or any space (no ID).
  const unsubscribeStore = store.subscribe?.((spaceId) => {
    const spaceIds =
      spaceId === undefined
        ? new Set([
            ...entries.keys(),
            ...loads.keys(),
            ...running.keys(),
            ...listeners.keys(),
          ])
        : isTracked(spaceId)
          ? [spaceId]
          : [];

    for (const id of spaceIds) {
      const result = reload(id, (state) => {
        const run = running.get(id);
        if (run) {
          stopIfCleared(run, state);
        }
      });
      if (!isPromise(result)) {
        notify(id);
      }
    }
  });

  // Connected spaces sync by themselves. This is for edits made offline to
  // spaces that aren't open any more, and to refresh status for subscribed
  // spaces that aren't connected.
  const onOnline = () => {
    for (const spaceId of listeners.keys()) {
      if (!connections.has(spaceId)) {
        notify(spaceId);
      }
    }
    sendPending();
  };

  const onOffline = () => {
    for (const spaceId of listeners.keys()) {
      notify(spaceId);
    }
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
  }

  function parse(stored: unknown): LocalState {
    const empty: LocalState = {
      version,
      cursor: 0,
      pulled: false,
      rows: {},
      outbox: [],
    };
    const state = stored as Partial<LocalState> | null | undefined;
    if (
      state?.version === version &&
      Number.isSafeInteger(state.cursor) &&
      state.cursor! >= 0 &&
      (state.epoch === undefined ||
        (Number.isSafeInteger(state.epoch) && state.epoch >= 0)) &&
      typeof state.rows === 'object' &&
      state.rows !== null &&
      !Array.isArray(state.rows) &&
      Array.isArray(state.outbox)
    ) {
      return state as LocalState;
    }
    if (state === undefined) {
      return empty;
    }
    // A new version, or a broken copy: pull everything again, but keep the
    // edits that haven't reached the server. Send them again in case the
    // server lost them.
    const outbox = Array.isArray(state?.outbox) ? state.outbox : [];
    return {
      ...empty,
      copy: state?.copy,
      outbox: outbox
        .filter(isOperation)
        .map(({ revision: _, ...operation }: Pending) => operation),
    };
  }

  /** The stored state, with anything `migrate` has for the space. */
  function load(
    spaceId: string,
  ): MaybePromise<{ state: LocalState; imported: boolean }> {
    return then(store.get(spaceId), (stored) =>
      then(migrate?.read(spaceId), (imported) => {
        const state = parse(stored);
        if (imported) {
          const known = new Set(state.outbox.map((item) => item.operationId));

          for (const operation of imported.outbox ?? []) {
            if (isOperation(operation) && !known.has(operation.operationId)) {
              const { revision: _, ...unsent } = operation as Pending;
              state.outbox.push(unsent);
              known.add(unsent.operationId);
            }
          }
          if (stored === undefined) {
            state.cursor = imported.cursor ?? 0;
            state.pulled = imported.pulled ?? false;
            for (const [entity, list] of Object.entries(imported.rows ?? {})) {
              state.rows[entity] = Object.fromEntries(
                list
                  .filter(
                    (row): row is Row =>
                      typeof row === 'object' &&
                      row !== null &&
                      typeof row.id === 'string',
                  )
                  .map((row) => [row.id, row]),
              );
            }
          }
        }
        return { state, imported: imported !== undefined };
      }),
    );
  }

  function remember(spaceId: string, state: LocalState): Entry {
    const cached: Entry = { state, arrays: new Map() };
    entries.set(spaceId, cached);
    // A read that is going on would bring back an older copy.
    loads.delete(spaceId);
    return cached;
  }

  /** The space changed elsewhere: read it again. */
  function forget(spaceId: string) {
    entries.delete(spaceId);
    loads.delete(spaceId);
  }

  function found(
    spaceId: string,
    { state, imported }: { state: LocalState; imported: boolean },
  ) {
    const cached = remember(spaceId, state);
    if (imported && !importing.has(spaceId)) {
      // Save it in this client's store soon, so the old copy can go.
      importing.add(spaceId);
      void updateState(spaceId, () => ({ value: undefined, write: false }))
        .catch((error: unknown) => onError(error, spaceId))
        .finally(() => importing.delete(spaceId));
    }
    return cached;
  }

  const blank = (): Entry => ({ state: parse(undefined), arrays: new Map() });

  /**
   * Reads the space from the store and updates the cache. Keeps the previous
   * cached entry visible while an async reload is in flight so UI never
   * flickers to an empty state on cross-tab writes.
   */
  function reload(
    spaceId: string,
    onLoaded?: (state: LocalState) => void,
  ): MaybePromise<Entry> {
    const result = load(spaceId);
    if (!isPromise(result)) {
      const fresh = found(spaceId, result);
      onLoaded?.(fresh.state);
      return fresh;
    }
    const promise: Promise<Entry> = result.then(
      (value) => {
        if (loads.get(spaceId) !== promise) {
          // Written, cleared, or reloaded again meanwhile.
          return entries.get(spaceId) ?? loads.get(spaceId) ?? blank();
        }
        const fresh = found(spaceId, value);
        onLoaded?.(fresh.state);
        notify(spaceId);
        return fresh;
      },
      (error: unknown) => {
        if (loads.get(spaceId) === promise) {
          loads.delete(spaceId);
        }
        onError(error, spaceId);
        return entries.get(spaceId) ?? blank();
      },
    );
    loads.set(spaceId, promise);
    return promise;
  }

  /**
   * The space as stored, read once and then kept in memory. Never rejects: a
   * failed read goes to `onError`, gives an empty space and is tried again on
   * the next call.
   */
  function loaded(spaceId: string): MaybePromise<Entry> {
    return loads.get(spaceId) ?? entries.get(spaceId) ?? reload(spaceId);
  }

  /** The space for reads. Empty until a store with promises has answered. */
  function entry(spaceId: string): Entry {
    const existing = entries.get(spaceId);
    if (existing) {
      return existing;
    }
    const result = loaded(spaceId);
    return isPromise(result) ? blank() : result;
  }

  async function withLock<T>(
    lock: string,
    task: () => MaybePromise<T>,
  ): Promise<T> {
    if (typeof navigator !== 'undefined' && navigator.locks) {
      // Async, as Node keeps the lock forever if the callback itself throws.
      return navigator.locks.request(lock, async () => task());
    }
    // Without Web Locks, at least serialize within this tab.
    const previous = localLocks.get(lock) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    localLocks.set(lock, next);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (localLocks.get(lock) === next) {
        localLocks.delete(lock);
      }
    }
  }

  /** Reads, changes and writes a space's state, one tab at a time. */
  async function updateState<T>(
    spaceId: string,
    change: (state: LocalState) => { value: T; write?: boolean },
  ): Promise<T> {
    return withLock(`${lockPrefix}${spaceId}`, () =>
      then(load(spaceId), ({ state, imported }) => {
        state.copy ??= randomId();
        const { value, write = true } = change(state);
        if (!write && !imported) {
          return value;
        }
        return then(store.set(spaceId, state), () => {
          remember(spaceId, state);
          notify(spaceId);
          if (!imported) {
            return value;
          }
          return Promise.resolve()
            .then(() => migrate!.remove(spaceId))
            .then(
              () => value,
              (error: unknown) => {
                onError(error, spaceId);
                return value;
              },
            );
        });
      }),
    );
  }

  /** Ends a run, without an error. */
  function stopRun(run: Run) {
    run.controller.abort();
    running.delete(run.spaceId);
  }

  /** Ends a run whose copy of the space is gone: another tab cleared it. */
  function stopIfCleared(run: Run, state: LocalState) {
    if (run.copy !== undefined && run.copy !== state.copy) {
      stopRun(run);
    }
  }

  /** Loads the state for a run, throwing if the run's space was cleared meanwhile. */
  async function loadInRun(run: Run) {
    run.controller.signal.throwIfAborted();
    const { state } = await load(run.spaceId);
    stopIfCleared(run, state);
    run.controller.signal.throwIfAborted();
    return state;
  }

  /** Updates the state, but throws if the run's space was cleared meanwhile. */
  function updateInRun<T>(
    run: Run,
    change: (state: LocalState) => { value: T; write?: boolean },
  ) {
    return updateState(run.spaceId, (state) => {
      run.controller.signal.throwIfAborted();
      // Another tab's storage event may not have arrived yet.
      stopIfCleared(run, state);
      run.controller.signal.throwIfAborted();
      return change(state);
    });
  }

  /** Drops edits the pulled rows already include. */
  function settle(state: LocalState) {
    state.outbox = state.outbox.filter(
      (operation) =>
        operation.revision === undefined || operation.revision > state.cursor,
    );
  }

  /** Group the outbox once. Only copy and edit a table when someone reads it. */
  function readTable(cached: Entry, entity: string) {
    if (!cached.view) {
      const { state } = cached;
      cached.view = {
        tables: state.outbox.length === 0 ? state.rows : { ...state.rows },
        unread: groupEdits(state.outbox),
      };
    }

    const { tables, unread } = cached.view;
    const edits = unread.get(entity);
    if (edits) {
      const copy = { ...getTable(tables, entity) };

      for (const edit of edits) {
        applyLocal(copy, edit);
      }
      tables[entity] = copy;
      unread.delete(entity);
    }
    return getTable(tables, entity);
  }

  /** The rows of an entity, including local edits. The array is stable until they change. */
  function rows<K extends keyof E & string>(
    spaceId: string,
    entity: K,
  ): E[K][] {
    const cached = entry(spaceId);
    let list = cached.arrays.get(entity);
    if (!list) {
      const table = readTable(cached, entity);
      list = table ? Object.values(table) : noRows;
      cached.arrays.set(entity, list);
    }
    return list as E[K][];
  }

  function get<K extends keyof E & string>(
    spaceId: string,
    entity: K,
    id: string,
  ): E[K] | undefined {
    return getRow(readTable(entry(spaceId), entity), id) as E[K] | undefined;
  }

  function pendingEdits(cached: Entry) {
    const { outbox } = cached.state;
    if (outbox.length === 0) {
      return 0;
    }

    // A write or reload replaces the entry even if only the revisions
    // changed. A caller that kept the transaction can still append edits.
    if (cached.pending?.length !== outbox.length) {
      cached.pending = {
        length: outbox.length,
        count: outbox.reduce(
          (count, edit) => (edit.revision === undefined ? count + 1 : count),
          0,
        ),
      };
    }
    return cached.pending.count;
  }

  function status(spaceId: string): SpaceStatus {
    const current = entries.get(spaceId) ?? loaded(spaceId);
    const cached = isPromise(current) ? blank() : current;
    const pending = pendingEdits(cached);
    const next: SpaceStatus = {
      status: isOffline()
        ? 'offline'
        : // A failed sync stays an error through retries until one succeeds.
          failed.has(spaceId)
          ? 'error'
          : running.has(spaceId)
            ? 'syncing'
            : pending
              ? 'pending'
              : 'synced',
      pending,
      pulled: cached.state.pulled,
      loaded: !isPromise(current),
    };
    const previous = statuses.get(spaceId);
    if (
      previous?.status === next.status &&
      previous.pending === next.pending &&
      previous.pulled === next.pulled &&
      previous.loaded === next.loaded
    ) {
      return previous;
    }
    statuses.set(spaceId, next);
    return next;
  }

  /** Applies edits locally right away and schedules a push. */
  async function mutate<T>(
    spaceId: string,
    change: (transaction: Transaction<E>) => T,
  ): Promise<T> {
    let changed = false;
    const result = await updateState(spaceId, (state) => {
      const view = createView(state.rows);
      state.outbox.forEach(view.apply);
      const add = (operation: Operation) => {
        changed = true;
        view.apply(operation);
        const last = state.outbox.at(-1);
        if (
          last?.revision !== undefined ||
          last?.sent ||
          last?.entity !== operation.entity ||
          last.id !== operation.id ||
          last.op === 'delete'
        ) {
          state.outbox.push(operation);
          return;
        }
        // Consecutive edits of one row become one operation, unless the last
        // was sent. It's a new one all the same, as one stored by an older
        // client may have been sent. Only the last can be merged: later ones
        // may depend on it.
        state.outbox[state.outbox.length - 1] =
          operation.op === 'delete'
            ? operation
            : {
                ...operation,
                op: last.op === 'insert' ? 'insert' : operation.op,
                data: { ...last.data, ...operation.data },
              };
      };
      const operationId = randomId;
      const transaction: Transaction<E> = {
        insert(entity, { id = randomId(), ...data }) {
          add({
            operationId: operationId(),
            entity,
            id,
            op: 'insert',
            data: stripUndefined(data),
          });
          return view.tables[entity][id] as E[typeof entity];
        },
        update(entity, id, patch) {
          if (!getRow(getTable(view.tables, entity), id)) {
            return undefined;
          }
          const { id: _, ...data } = patch as Patch<E[typeof entity]> & {
            id?: string;
          };
          add({
            operationId: operationId(),
            entity,
            id,
            op: 'update',
            data: stripUndefined(data),
          });
          return view.tables[entity][id] as E[typeof entity];
        },
        delete(entity, id) {
          add({ operationId: operationId(), entity, id, op: 'delete' });
        },
        get: (entity, id) =>
          getRow(getTable(view.tables, entity), id) as
            | E[typeof entity]
            | undefined,
        rows: (entity) =>
          Object.values(
            getTable(view.tables, entity) ?? {},
          ) as E[typeof entity][],
      };
      return { value: change(transaction), write: changed };
    });
    if (changed) {
      schedule(spaceId);
    }
    return result;
  }

  async function request<T>(
    { spaceId, controller }: Run,
    path: string,
    init?: RequestInit,
  ): Promise<T> {
    controller.signal.throwIfAborted();
    const { signal, cleanup } = combineSignals(
      controller.signal,
      AbortSignal.timeout(requestTimeout),
    );
    try {
      const response = await (customFetch ?? fetch)(
        `${baseUrl}/${encodeURIComponent(spaceId)}${path}`,
        {
          ...init,
          headers: {
            accept: 'application/json',
            ...(init?.body ? { 'content-type': 'application/json' } : {}),
          },
          signal,
        },
      );
      if (!response.ok) {
        throw new SyncHttpError(response.status);
      }
      return await response.json();
    } finally {
      cleanup?.();
    }
  }

  async function push(run: Run): Promise<Position> {
    const { spaceId } = run;
    const encoder = new TextEncoder();
    let limit = pushBatchSize;
    // Marks the batch sent in the same write that picks it, before the
    // request, so no edit is merged into it from then on.
    const unsent = () =>
      updateInRun(run, (state) => {
        const batch: Operation[] = [];
        let marked = false;
        let bytes = 0;
        let unmeasured = '';

        for (const pending of state.outbox) {
          if (pending.revision !== undefined) {
            continue;
          }
          const { sent, revision: _, ...operation } = pending;
          // Count one separator per operation. Even ASCII reaches the limit
          // at this many code units, so keep at most that much for sizing.
          bytes++;
          unmeasured += JSON.stringify(operation).slice(0, pushBatchBytes);

          // One UTF-16 code unit takes at most three UTF-8 bytes. Only
          // encode the accumulated text if it might put us over the limit.
          if (bytes + 3 * unmeasured.length > pushBatchBytes) {
            bytes += encoder.encode(unmeasured).length;
            unmeasured = '';
          }

          if (
            batch.length === limit ||
            (batch.length > 0 && bytes > pushBatchBytes)
          ) {
            break;
          }
          batch.push(operation);
          if (!sent) {
            pending.sent = true;
            marked = true;
          }
        }
        return {
          value: { batch, cursor: state.cursor, epoch: state.epoch },
          write: marked,
        };
      });

    for (let next = await unsent(); ; next = await unsent()) {
      const { batch } = next;
      if (batch.length === 0) {
        return { cursor: next.cursor, epoch: next.epoch };
      }
      let response: PushResponse;
      try {
        response = await request<PushResponse>(run, '', {
          method: 'POST',
          body: JSON.stringify(batch),
        });
      } catch (error) {
        const code = error instanceof SyncHttpError ? error.status : 0;
        if (batch.length > 1 && (code === 400 || code === 413)) {
          // The server takes fewer operations or bytes than we sent, or one
          // operation is bad. Smaller pushes get the others through.
          limit = Math.ceil(batch.length / 2);
          continue;
        }
        if (code !== 413) {
          throw error;
        }
        // Too large on its own: it would block the outbox forever.
        response = {
          revision: 0,
          rejected: [
            {
              operationId: batch[0].operationId,
              reason: 'The operation is too large',
            },
          ],
        };
      }
      const sent = new Set(batch.map((operation) => operation.operationId));
      const rejected = new Map(
        response.rejected.map((item) => [item.operationId, item.reason]),
      );
      const after = await updateInRun(run, (state) => {
        state.outbox = state.outbox.filter(
          (operation) => !rejected.has(operation.operationId),
        );
        for (const operation of state.outbox) {
          if (sent.has(operation.operationId)) {
            operation.revision = response.revision;
          }
        }
        // Only settle if the server hasn't gone backwards (e.g. backup restore);
        // otherwise keep the edits visible until `pull` applies the reset.
        if (response.revision >= state.cursor) {
          settle(state);
        }
        return {
          value: {
            hasMore: state.outbox.some(
              (operation) => operation.revision === undefined,
            ),
            cursor: state.cursor,
            epoch: state.epoch,
          },
        };
      });

      for (const operation of batch) {
        const reason = rejected.get(operation.operationId);
        if (reason !== undefined) {
          onReject(operation, reason, spaceId);
        }
      }
      // If `onReject` ran, it may have added or cleared edits, so check again.
      if (!after.hasMore && rejected.size === 0) {
        return { cursor: after.cursor, epoch: after.epoch };
      }
    }
  }

  /**
   * True if the page changes nothing in the stored space, and this tab shows
   * that copy of it. The tab can have missed a write in another tab, e.g.
   * with a store without `subscribe`. With edits in an outbox it is false:
   * `settle` may drop some of them.
   */
  function isUpToDate(spaceId: string, state: LocalState, page: PullResponse) {
    const shown = entries.get(spaceId)?.state;
    return (
      page.changes.length === 0 &&
      [state, shown].every(
        (local) =>
          local?.pulled &&
          local.outbox.length === 0 &&
          local.cursor === page.cursor &&
          local.epoch === page.epoch,
      )
    );
  }

  async function pull(run: Run, initial?: Position) {
    let position = initial;
    let hasMore = true;
    let pulledCursor = 0;

    while (hasMore) {
      const { cursor, epoch } = position ?? (await loadInRun(run));
      const page = await request<PullResponse>(
        run,
        `?since=${cursor}${epoch === undefined ? '' : `&epoch=${epoch}`}`,
      );
      const result = await updateInRun(run, (state) => {
        const next = (applied: boolean) => ({
          applied,
          cursor: state.cursor,
          epoch: state.epoch,
        });
        if (page.reset) {
          state.rows = {};
          state.pulled = false;
          if (state.outbox.length) {
            // The server may have lost them, e.g. in a restore from backup.
            state.outbox = state.outbox.map(
              ({ revision: _, ...operation }) => operation,
            );
            run.again = true;
          }
        } else if (state.cursor !== cursor) {
          // Someone else moved the cursor meanwhile. Pull from there.
          return { value: next(false), write: false };
        } else if (cursor === 0) {
          // A pull from scratch has no deletes, so it replaces the rows, e.g.
          // ones brought in by `migrate`.
          state.rows = {};
          state.pulled = false;
        } else if (isUpToDate(run.spaceId, state, page)) {
          // Most syncs find nothing new. A write would store the whole space
          // again, and give new rows to render in every tab that has it open.
          pulledCursor = cursor;
          return { value: next(true), write: false };
        }
        for (const change of page.changes) {
          const table =
            getTable(state.rows, change.entity) ??
            (state.rows[change.entity] = {});
          if (change.op === 'upsert') {
            table[change.id] = change.data;
          } else {
            delete table[change.id];
          }
        }
        state.cursor = page.cursor;
        state.epoch = page.epoch;
        state.pulled ||= !page.hasMore;
        settle(state);
        pulledCursor = state.cursor;
        return { value: next(true) };
      });
      if (
        result.applied &&
        page.hasMore &&
        page.cursor <= (page.reset ? 0 : cursor)
      ) {
        throw new Error('Sync page did not advance');
      }
      position = { cursor: result.cursor, epoch: result.epoch };
      hasMore = page.hasMore || !result.applied;
    }
    return pulledCursor;
  }

  /**
   * Pushes local edits, then pulls changes, also when the server answers the
   * push with a 403. Concurrent calls share a run, and one tab syncs a space
   * at a time. Never rejects: errors go to `onError` and show in the status
   * until a later sync succeeds.
   */
  function sync(spaceId: string): Promise<void> {
    if (closed) {
      return Promise.resolve();
    }
    const active = running.get(spaceId);
    if (active) {
      active.again = true;
      return active.task;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const stopped = new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve());
    });
    const perform = async () => {
      let pulledCursor = 0;
      try {
        // Before waiting for the lock, to notice if the space is cleared then.
        run.copy =
          (await load(spaceId)).state.copy ??
          (await updateInRun(run, (state) => ({ value: state.copy })));
        await Promise.race([
          stopped,
          withLock(`${name}:sync-run:${spaceId}`, () => {
            if (signal.aborted) {
              return;
            }
            const rounds = async () => {
              let refused: unknown;

              do {
                run.again = false;
                run.wantRevision = 0;
                refused = undefined;

                let position: Position | undefined;
                try {
                  position = await push(run);
                } catch (error) {
                  if (!isForbidden(error)) {
                    throw error;
                  }
                  // Pull all the same, so a user who may only read still gets
                  // the changes of others.
                  refused = error;
                }
                pulledCursor = await pull(run, position);
              } while (run.again || run.wantRevision > pulledCursor);

              // The edits are not saved, so the sync has failed.
              if (refused) {
                throw refused;
              }
            };
            // A stopped run lets go of the lock at once, so the next one need
            // not wait for its request.
            return Promise.race([stopped, rounds()]);
          }),
        ]);
        if (signal.aborted) {
          return;
        }
        failed.delete(spaceId);
        transient.delete(spaceId);
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        failed.add(spaceId);
        if (isTransient(error)) {
          transient.add(spaceId);
        } else {
          transient.delete(spaceId);
        }
        onError(error, spaceId);
        if (transient.has(spaceId) && !connections.has(spaceId)) {
          // Nothing else syncs a space that isn't connected.
          void then(hasUnsent(spaceId), (unsent) => {
            if (unsent && !signal.aborted && !connections.has(spaceId)) {
              schedule(spaceId, pollInterval);
            }
          });
        }
      } finally {
        if (running.get(spaceId) === run) {
          running.delete(spaceId);
        }
        // A trigger that came in as the run was finishing. Not if `onError`
        // cleared the space. Before `notify`, so a listener that clears the
        // space stops this one too.
        if (
          !signal.aborted &&
          !failed.has(spaceId) &&
          (run.again || run.wantRevision > pulledCursor)
        ) {
          void sync(spaceId);
        }
        notify(spaceId);
      }
    };
    const run: Run = {
      spaceId,
      again: false,
      wantRevision: 0,
      controller,
      task: Promise.resolve().then(perform),
    };
    running.set(spaceId, run);
    notify(spaceId);
    return run.task;
  }

  function hasUnsent(spaceId: string) {
    return then(loaded(spaceId), ({ state }) =>
      state.outbox.some((operation) => operation.revision === undefined),
    );
  }

  /** The spaces on this device, also those `migrate` has not brought in. */
  function storedSpaces() {
    return then(store.keys(), (spaceIds) =>
      then(migrate?.keys?.(), (old = []) => [
        ...new Set([...spaceIds, ...old]),
      ]),
    );
  }

  /**
   * Syncs every space on this device that has edits not yet sent and isn't
   * connected. Runs by itself when the device comes online and when a space
   * is connected. Call it to send what is left, e.g. at startup.
   */
  async function syncPending(): Promise<void> {
    if (closed) {
      return;
    }
    await then(storedSpaces(), (spaceIds) =>
      all(
        spaceIds.map((spaceId) =>
          connections.has(spaceId) || isOffline()
            ? undefined
            : then(hasUnsent(spaceId), (unsent) =>
                unsent ? sync(spaceId) : undefined,
              ),
        ),
      ),
    );
  }

  function sendPending() {
    syncPending().catch(() => {
      // A store that fails reports it when its spaces are read.
    });
  }

  function schedule(spaceId: string, delay = scheduleDelay) {
    if (closed) {
      return;
    }
    clearTimeout(timers.get(spaceId));
    timers.set(
      spaceId,
      setTimeout(() => {
        timers.delete(spaceId);
        // Offline, the push would only fail. Going online syncs instead.
        // The edits can be gone by now, e.g. cleared in another tab.
        void then(hasUnsent(spaceId), (unsent) => {
          if (unsent && !isOffline()) {
            void sync(spaceId);
          }
        });
      }, delay),
    );
  }

  function listen(spaceId: string, trigger: () => void) {
    let source: EventSource | undefined;
    let lastSeen = 0;
    let failures = 0;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reconnect = (delay: number) => {
      source?.close();
      timer ??= setTimeout(open, delay);
    };

    function open() {
      timer = undefined;
      if (isOffline()) {
        return;
      }
      source = new EventSource(
        `${baseUrl}/${encodeURIComponent(spaceId)}/events`,
        {
          withCredentials: true,
        },
      );
      const current = source;
      lastSeen = Date.now();
      const on = (type: string, listener: (event: Event) => void) =>
        current.addEventListener(type, (event) => {
          if (!stopped && current === source) {
            listener(event);
          }
        });
      on('open', () => {
        lastSeen = Date.now();
        failures = 0;
        // Catch up on what happened while disconnected.
        trigger();
      });
      on('heartbeat', () => {
        lastSeen = Date.now();
      });
      on('data', (event) => {
        lastSeen = Date.now();
        let revision = NaN;
        try {
          revision = (JSON.parse((event as MessageEvent).data) as SyncEvent)
            .revision;
        } catch {
          // Sync anyway.
        }
        if (Number.isFinite(revision)) {
          const active = running.get(spaceId);
          if (active) {
            active.wantRevision = Math.max(active.wantRevision, revision);
          } else if (!(revision <= entry(spaceId).state.cursor)) {
            // Skip the echo of our own push.
            trigger();
          }
        } else {
          trigger();
        }
      });
      on('error', () => {
        // Usually the server is gone. Syncing fails fast and shows that.
        trigger();
        if (current.readyState === EventSource.CLOSED) {
          reconnect(reconnectDelay(failures++));
        }
      });
    }
    const watchdog = setInterval(() => {
      if (
        !isOffline() &&
        source &&
        source.readyState !== EventSource.CLOSED &&
        Date.now() - lastSeen > silenceTimeout
      ) {
        trigger();
        reconnect(0);
      }
    }, 5_000);
    const revive = (force: boolean) => {
      if (
        force ||
        !source ||
        source.readyState === EventSource.CLOSED ||
        Date.now() - lastSeen > silenceTimeout
      ) {
        failures = 0;
        clearTimeout(timer);
        timer = undefined;
        source?.close();
        open();
      }
    };
    open();
    return {
      revive,
      close() {
        stopped = true;
        clearTimeout(timer);
        clearInterval(watchdog);
        source?.close();
      },
    };
  }

  function start(spaceId: string) {
    const trigger = () => {
      if (!isOffline()) {
        void sync(spaceId);
      }
    };

    // Returning to a tab often fires `visibilitychange` followed immediately
    // by `focus`; avoid queuing a second round when one is already running.
    const wake = () => {
      if (!isOffline() && !running.has(spaceId)) {
        void sync(spaceId);
      }
    };
    const stream =
      events && typeof EventSource !== 'undefined'
        ? listen(spaceId, trigger)
        : undefined;
    const online = () => {
      // A failure from before going offline is stale.
      failed.delete(spaceId);
      notify(spaceId);
      stream?.revive(true);
      trigger();
    };

    const visible = () => {
      if (document.visibilityState === 'visible' && !isOffline()) {
        stream?.revive(false);
        wake();
      }
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('online', online);
      window.addEventListener('focus', wake);
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', visible);
    }
    const interval = setInterval(trigger, pollInterval);
    trigger();
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('online', online);
        window.removeEventListener('focus', wake);
      }
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', visible);
      }
      clearInterval(interval);
      stream?.close();
    };
  }

  /**
   * Keeps a space in sync until the returned function is called: syncs now,
   * on changes from the server, when the window gets focus or comes online,
   * and every 30 seconds. Connections to the same space are shared.
   */
  function connect(spaceId: string): () => void {
    if (closed) {
      return () => {};
    }
    let connection = connections.get(spaceId);
    if (!connection) {
      connection = { count: 0, close: start(spaceId) };
      connections.set(spaceId, connection);
      // The app is in use: send what other spaces have waiting.
      sendPending();
    }
    const shared = connection;
    shared.count += 1;
    let connected = true;
    return () => {
      if (connected) {
        connected = false;
        shared.count -= 1;
        if (shared.count === 0) {
          connections.delete(spaceId);
          shared.close();
          if (transient.has(spaceId)) {
            void then(hasUnsent(spaceId), (unsent) => {
              if (unsent && !timers.has(spaceId) && !connections.has(spaceId)) {
                // The connection's own retries stop here. A sync that is
                // scheduled already is kept: it is sooner.
                schedule(spaceId, pollInterval);
              }
            });
          }
        }
      }
    };
  }

  /** Stops what goes on in this tab for the spaces, and forgets them. */
  function stopSpaces(spaceIds: Iterable<string>) {
    for (const id of spaceIds) {
      forget(id);
      statuses.delete(id);
      // A sync scheduled before would pull the space again.
      clearTimeout(timers.get(id));
      timers.delete(id);
      // The failure belongs to the data that is gone.
      failed.delete(id);
      transient.delete(id);
      const run = running.get(id);
      if (run) {
        stopRun(run);
      }
    }
  }

  // Overloads, so an ID that may be undefined is a type error: it would clear
  // all spaces.
  /**
   * Removes all local data, including edits not yet sent, e.g. on logout.
   * Syncs that are running or scheduled stop. Resolves once the store is
   * cleared.
   */
  function clear(): Promise<void>;
  /** Removes the local data of one space, e.g. when the user leaves it. */
  function clear(spaceId: string): Promise<void>;
  function clear(spaceId?: string): Promise<void> {
    // Anything else than an ID clears all: `clear` may be used as a callback.
    const one = typeof spaceId === 'string';
    const known = () =>
      one
        ? [spaceId as string]
        : [
            ...entries.keys(),
            ...loads.keys(),
            ...timers.keys(),
            ...running.keys(),
            ...listeners.keys(),
            ...failed,
            ...transient,
            ...connections.keys(),
          ];

    const remove = (id: string) =>
      then(store.delete(id), () => migrate?.remove(id));
    // Track any unlocked removal started for a space so the locked removal
    // waits for it before releasing the lock. Otherwise a slow unlocked delete
    // could finish after a subsequent write and wipe it out.
    const pendingRemoves = new Map<string, Promise<unknown>>();
    const removeNow = (id: string) => {
      const result = remove(id);
      if (isPromise(result)) {
        pendingRemoves.set(
          id,
          result.catch(() => {}),
        );
      }
      return result;
    };
    // A write that read a space before it was removed, here or in another
    // tab, writes it back. Writes hold the space's lock, so it is removed
    // again after them. For the spaces this tab knows, the lock is asked for
    // now, so writes asked for after `clear` come after it. Spaces only the
    // store's keys show get it later: wait for `clear` before writing them.
    const locked = new Map<string, Promise<void>>();
    const removeLocked = (id: string) => {
      if (!locked.has(id)) {
        const task = withLock(`${lockPrefix}${id}`, () =>
          then(pendingRemoves.get(id), () =>
            then(remove(id), () => {
              forget(id);
              notify(id);
            }),
          ),
        );
        task.catch(() => {});
        locked.set(id, task);
      }
    };
    // At once, as a store with promises takes a while. Before `stopSpaces`
    // forgets them.
    const first = known();
    stopSpaces(first);
    const done = then(one ? [] : storedSpaces(), (stored) => {
      const spaceIds = new Set([...first, ...known(), ...stored]);
      // Spaces locked already are removed under the lock, so a write asked
      // for after `clear` is kept.
      const late = [...spaceIds].filter((id) => !locked.has(id));
      return then(all(late.map(removeNow)), async () => {
        // Again, for what started meanwhile.
        stopSpaces(late);
        spaceIds.forEach((id) => notify(id));
        spaceIds.forEach(removeLocked);
        await Promise.all(locked.values());
      });
    });
    // After a store that answers at once has removed them.
    first.forEach(removeLocked);
    return Promise.resolve(done);
  }

  /**
   * Stops syncing: closes the connections, stops running and scheduled
   * syncs, and lets go of the window, the store and other tabs. Reads and
   * edits still work on this device. Unsent edits are kept, for the next
   * client to send. Resolves once the store is closed.
   */
  function close(): Promise<void> {
    closing ??= stop();
    return closing;
  }

  async function stop() {
    closed = true;
    for (const connection of connections.values()) {
      connection.close();
    }
    connections.clear();
    for (const timer of timers.values()) {
      clearTimeout(timer);
    }
    timers.clear();
    for (const run of running.values()) {
      stopRun(run);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    }
    // Older stores return nothing, or whatever their own subscribe returns.
    if (typeof unsubscribeStore === 'function') {
      unsubscribeStore();
    }
    await store.close?.();
  }

  return {
    rows,
    get,
    status,
    /**
     * Reads the space from the store, if it is not read yet. Wait for it
     * before you trust `status().pending` with a store that uses promises.
     */
    async load(spaceId: string) {
      await loaded(spaceId);
    },
    subscribe,
    mutate,
    insert: <K extends keyof E & string>(
      spaceId: string,
      entity: K,
      data: Insert<E[K]>,
    ) => mutate(spaceId, (transaction) => transaction.insert(entity, data)),
    update: <K extends keyof E & string>(
      spaceId: string,
      entity: K,
      id: string,
      patch: Patch<E[K]>,
    ) =>
      mutate(spaceId, (transaction) => transaction.update(entity, id, patch)),
    delete: <K extends keyof E & string>(
      spaceId: string,
      entity: K,
      id: string,
    ) => mutate(spaceId, (transaction) => transaction.delete(entity, id)),
    connect,
    sync,
    syncPending,
    clear,
    close,
  };
}

export type SyncClient<E extends Entities<E>> = ReturnType<
  typeof createSyncClient<E>
>;
