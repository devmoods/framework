/**
 * The wire protocol between `@devmoods/sync-engine/server` and
 * `@devmoods/sync-engine/client`.
 *
 * A space (a list, a household, a project) is the unit of sync and access
 * control. Each space has its own revision counter. A client keeps a copy of
 * the rows in a space, a cursor (the last revision it has pulled) and an
 * outbox of local operations not yet reflected in that copy.
 */

/** Every synced row has a string ID, chosen by the client that creates it. */
export interface Row {
  id: string;
}

/** Entity names mapped to their row types, e.g. `{ items: Item }`. */
export type EntityMap = Record<string, Row>;

/**
 * A local edit. `insert` creates a row (or updates it if the ID exists),
 * `update` changes the given fields of an existing row, and `delete` removes
 * it. `data` only holds the fields being written, never the ID.
 */
export type Operation =
  | {
      operationId: string;
      entity: string;
      id: string;
      op: 'insert' | 'update';
      data: Record<string, unknown>;
    }
  | { operationId: string; entity: string; id: string; op: 'delete' };

export interface PushResponse {
  /** The space's revision after the operations were applied. */
  revision: number;
  /** Operations the server refused. They will never succeed, so drop them. */
  rejected: { operationId: string; reason: string }[];
}

/** The current state of a row that changed after the cursor. */
export type Change =
  | { entity: string; id: string; op: 'upsert'; data: Row }
  | { entity: string; id: string; op: 'delete' };

export interface PullResponse {
  changes: Change[];
  /** Pass as `since` in the next pull. */
  cursor: number;
  /** Pass as `epoch` in the next pull. A new epoch makes clients start over. */
  epoch: number;
  hasMore: boolean;
  /** The client's copy is stale: drop it and apply this page from scratch. */
  reset?: boolean;
}

/** Sent over server-sent events when a space changes. */
export interface SyncEvent {
  revision: number;
}
