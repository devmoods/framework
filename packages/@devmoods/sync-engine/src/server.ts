import { randomUUID } from 'node:crypto';

import {
  BadRequest,
  createEventStream,
  createRouter,
  type EventStreamBackend,
  getLogger,
  joinStatements,
  jsonSchema,
  type Postgres,
  type QueryValue,
  type Request,
  sql,
} from '@devmoods/express-extras';
import { type StandardSchemaV1 } from '@standard-schema/spec';

import {
  type Change,
  type Operation,
  type PullResponse,
  type PushResponse,
  type Row,
  type SyncEvent,
} from './index.js';

export type * from './index.js';

/**
 * The engine's own tables. Copy them into a migration. `space_id` is text so
 * any ID type works for spaces.
 */
export const syncTables = `
create table sync_engine_spaces (
  space_id text primary key,
  revision bigint not null default 0,
  -- Bump to make every client drop its copy and pull again.
  epoch integer not null default 0
);

-- The latest revision of each row that ever changed. Pulls read the rows
-- themselves, so this is all the history the engine keeps.
create table sync_engine_changes (
  space_id text not null references sync_engine_spaces (space_id) on delete cascade,
  entity text not null,
  entity_id text not null,
  revision bigint not null,
  deleted boolean not null,
  primary key (space_id, entity, entity_id)
);

create unique index sync_engine_changes_revision on sync_engine_changes (space_id, revision);

-- Applied operation IDs, so a retried push is not applied twice.
create table sync_engine_operations (
  space_id text not null references sync_engine_spaces (space_id) on delete cascade,
  operation_id text not null,
  created_at timestamptz not null default now(),
  primary key (space_id, operation_id)
);
`;

export interface EntityConfig<Context = any> {
  /**
   * The table must have an `id` primary key, the space column, `updated_at`
   * and a nullable `deleted_at`. Rows are soft-deleted, until `prune`
   * deletes them, and their IDs are never reused.
   */
  table: string;
  /**
   * Fields clients may write, with a validator for each. A field is stored in
   * the snake_cased column (`thingId` in `thing_id`). Fields not listed here
   * are ignored, so clients can't set columns like `created_by`.
   */
  fields: Record<string, StandardSchemaV1>;
  /** Validates row IDs from clients. Defaults to a string of 1–128 characters. */
  id?: StandardSchemaV1<unknown, string>;
  /**
   * The row belongs to a row of another entity. Deleting the parent deletes
   * its children, and writes to a child of a deleted parent are dropped.
   */
  parent?: { entity: string; field: string };
  /** Extra columns for new rows, e.g. `{ created_by: context.userId }`. */
  defaults?: (context: Context) => Record<string, QueryValue>;
  /**
   * Columns clients can read but not write, like `createdBy` or `createdAt`.
   * The validators only give the types. A row a client just made doesn't have
   * them until it is pulled, so they are optional in the row type.
   */
  readonly?: Record<string, StandardSchemaV1>;
  /**
   * Runs before each insert, update and delete from a client or `apply`, in
   * the same transaction. Throw a `Rejection` to refuse the write. Return
   * columns to write along with it, e.g. `{ updated_by: context.userId }`.
   * Not called for children deleted with their parent.
   *
   * An insert of a row that exists updates it, with the returned columns
   * too. So decide by `exists`, not by `op`, what a client may do.
   */
  beforeWrite?: (
    write: Write<Context>,
  ) =>
    | void
    | Record<string, QueryValue>
    | Promise<void | Record<string, QueryValue>>;
}

/**
 * `EntityConfig` with methods, which TypeScript compares less strictly. It
 * checks `entities` once before it knows what `authorize` returns. `Context`
 * is `unknown` then, and hooks with a type on their parameter would fail.
 */
interface InferableEntityConfig<Context> extends Omit<
  EntityConfig<Context>,
  'defaults' | 'beforeWrite'
> {
  defaults?(context: Context): Record<string, QueryValue>;
  beforeWrite?(
    write: Write<Context>,
  ):
    | void
    | Record<string, QueryValue>
    | Promise<void | Record<string, QueryValue>>;
}

/**
 * The strict check of the hooks, once `Context` is known. An `authorize` that
 * returns `unknown` looks the same as not known yet, so it is not checked.
 */
type CheckHooks<Context> = unknown extends Context
  ? unknown
  : {
      entities: Record<string, EntityConfig<Context>>;
      onChange?: (change: SpaceChange<Context>) => void | Promise<void>;
    };

export interface Write<Context = any> {
  spaceId: string;
  op: 'insert' | 'update' | 'delete';
  id: string;
  /**
   * The row is in the space and not deleted. It can be false for an update
   * or a delete (nothing happens then), and true for an insert, which then
   * updates the row.
   */
  exists: boolean;
  /** The validated fields of an insert or update. Empty for a delete. */
  data: Record<string, unknown>;
  context: Context;
}

/** One change of a row. */
export interface RowChange {
  entity: string;
  id: string;
  /** The row is deleted, or for a `touch`, gone from the space. */
  deleted: boolean;
  /**
   * What happened to the row, which can differ from what the client sent: an
   * insert of a row that exists is an `update`. Children deleted with their
   * parent are a `delete` each, after the parent. `touch` is from
   * `engine.touch()`, which doesn't know what was done to the row.
   */
  op: 'insert' | 'update' | 'delete' | 'touch';
  /**
   * The names of the fields in the insert or update, also those that got the
   * value they had. Without columns from `defaults` and `beforeWrite`. Empty
   * for a `delete` and a `touch`.
   */
  fields: string[];
}

/** What changed in a space, in order. A row can be there more than once. */
export interface SpaceChange<Context = any> {
  spaceId: string;
  /** The space's revision after the changes. */
  revision: number;
  /**
   * Who did it: what `authorize` returned for the push, or what `apply` was
   * given. Undefined for `touch`, which has no context.
   */
  context: Context | undefined;
  changes: RowChange[];
}

export interface SyncEngineOptions<
  Context,
  Entities extends Record<string, InferableEntityConfig<Context>>,
> {
  postgres: Postgres;
  /**
   * Checks that the request may read or write the space, and returns the
   * context passed to `defaults`, `beforeWrite` and `onChange`. Throw (e.g.
   * `Forbidden()`) to deny access.
   */
  authorize: (request: {
    spaceId: string;
    access: 'read' | 'write';
    req: Request;
  }) => Context | Promise<Context>;
  entities: Entities;
  /** Notifies clients of changes. Without it, clients poll. */
  events?: EventStreamBackend;
  /**
   * Called after changes are saved, e.g. to send push notifications. In
   * your own transaction, that is after it commits. An error is logged and
   * doesn't fail the write. The push is not answered
   * until it is done, so keep it fast: clients give up after 15 seconds.
   */
  // A method, for the same reason as in `InferableEntityConfig`.
  onChange?(change: SpaceChange<NoInfer<Context>>): void | Promise<void>;
  /** The column in each entity table that holds the space ID. */
  spaceColumn?: string;
  /** Validates space IDs. Defaults to a string of 1–128 characters. */
  spaceId?: StandardSchemaV1<unknown, string>;
  /** Changes per pull. */
  pageSize?: number;
  /** Operations per push. */
  batchSize?: number;
}

type InferFields<Fields> = {
  [Field in keyof Fields]: Fields[Field] extends StandardSchemaV1
    ? StandardSchemaV1.InferOutput<Fields[Field]>
    : never;
};

/** The row types of an engine: `InferEntities<typeof engine>`. */
export type InferEntities<Engine> = Engine extends {
  entities: infer Entities;
}
  ? {
      [Name in keyof Entities]: Entities[Name] extends { fields: infer Fields }
        ? Entities[Name] extends {
            readonly: infer ReadOnly extends Record<string, StandardSchemaV1>;
          }
          ? Row & InferFields<Fields> & Partial<InferFields<ReadOnly>>
          : Row & InferFields<Fields>
        : never;
    }
  : never;

/** An operation from server code. The operation ID is optional there. */
export type ServerOperation = (Operation extends infer Op
  ? Op extends Operation
    ? Omit<Op, 'operationId'>
    : never
  : never) & { operationId?: string };

const vendor = 'devmoods-sync-engine';

function stringOfLength(name: string): StandardSchemaV1<unknown, string> {
  return {
    '~standard': {
      version: 1,
      vendor,
      validate: (value) =>
        typeof value === 'string' && value.length > 0 && value.length <= 128
          ? { value }
          : { issues: [{ message: `${name} must have 1–128 characters` }] },
    },
  };
}

/**
 * A refused operation: it will never succeed, so the client drops it. Throw
 * it from `beforeWrite` with a reason for the client's `onReject`.
 */
export class Rejection extends Error {}

/**
 * Data (22) and integrity (23) errors mean the operation itself is bad, and
 * so does `raise exception` in a trigger (P0001).
 */
function isRejection(error: unknown): error is Error {
  if (error instanceof Rejection) {
    return true;
  }
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^(2[23][0-9A-Z]{3}|P0001)$/.test(code);
}

/**
 * What the client is told. Not the `detail` from Postgres, which
 * `@devmoods/postgres` adds at the end of the message: for a check or not-null
 * constraint it is the whole row, also columns the client must not see.
 */
function getReason(error: Error): string {
  const { detail } = error as { detail?: unknown };
  const suffix = `: ${detail}`;
  return detail && error.message.endsWith(suffix)
    ? error.message.slice(0, -suffix.length)
    : error.message;
}

/** Why an operation can't have the ID, if it can't. */
function getIdIssue(operationId: string): string | undefined {
  if (operationId.length === 0 || operationId.length > 128) {
    return 'Operation ID must have 1–128 characters';
  }
  // Postgres can't store these, and looks up all IDs in a push at once.
  return operationId.includes('\0')
    ? 'Operation ID must not have null characters'
    : undefined;
}

async function validate<Output>(
  schema: StandardSchemaV1<unknown, Output>,
  value: unknown,
): Promise<StandardSchemaV1.Result<Output>> {
  return schema['~standard'].validate(value);
}

const toColumn = (field: string) =>
  field.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

interface LogEntry {
  entity: string;
  entity_id: string;
  revision: string;
  deleted: boolean;
}

/** What a pull reads before the rows. */
interface LogPage {
  revision: number;
  epoch: number;
  entries: LogEntry[];
  hasMore: boolean;
  /** The cursor the entries are after. 0 after a reset. */
  from: number;
  reset: boolean;
}

const pullQuery = jsonSchema<{ since?: string; epoch?: string }>({
  type: 'object',
  properties: {
    since: { type: 'string', pattern: '^[0-9]{1,15}$' },
    epoch: { type: 'string', pattern: '^[0-9]{1,9}$' },
  },
});

const pullResponse = jsonSchema<PullResponse>({
  type: 'object',
  required: ['changes', 'cursor', 'epoch', 'hasMore'],
  properties: {
    changes: {
      type: 'array',
      items: {
        type: 'object',
        required: ['entity', 'id', 'op'],
        properties: {
          entity: { type: 'string' },
          id: { type: 'string' },
          op: { enum: ['upsert', 'delete'] },
          data: { type: 'object' },
        },
      },
    },
    cursor: { type: 'integer' },
    epoch: { type: 'integer' },
    hasMore: { type: 'boolean' },
    reset: { type: 'boolean' },
  },
});

const pushResponse = jsonSchema<PushResponse>({
  type: 'object',
  required: ['revision', 'rejected'],
  properties: {
    revision: { type: 'integer' },
    rejected: {
      type: 'array',
      items: {
        type: 'object',
        required: ['operationId', 'reason'],
        properties: {
          operationId: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
  },
});

const eventSchema = jsonSchema<SyncEvent>({
  type: 'object',
  required: ['revision'],
  properties: { revision: { type: 'integer' } },
});

export function createSyncEngine<
  Context,
  Entities extends Record<string, InferableEntityConfig<Context>>,
>({
  postgres,
  authorize,
  entities,
  events,
  onChange,
  spaceColumn = 'space_id',
  spaceId: spaceIdSchema = stringOfLength('Space ID'),
  pageSize = 500,
  batchSize = 100,
}: SyncEngineOptions<Context, Entities> & CheckHooks<NoInfer<Context>>) {
  const space = sql.identifier(spaceColumn);
  const defaultId = stringOfLength('ID');

  if (!Number.isInteger(pageSize) || pageSize < 1) {
    throw new RangeError('pageSize must be a positive integer');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new RangeError('batchSize must be a positive integer');
  }

  const entityConfig = (name: string): EntityConfig<Context> | undefined =>
    Object.hasOwn(entities, name) ? entities[name] : undefined;

  /** Child entities and the column that points at their parent, per parent. */
  const children = new Map<string, { entity: string; column: string }[]>();

  for (const [name, entity] of Object.entries(entities)) {
    for (const field of Object.keys(entity.readonly ?? {})) {
      if (Object.hasOwn(entity.fields, field)) {
        throw new Error(`${field} of ${name} is both a field and read-only`);
      }
    }
    if (!entity.parent) {
      continue;
    }
    if (!entityConfig(entity.parent.entity)) {
      throw new Error(`Unknown parent entity ${entity.parent.entity}`);
    }
    if (!Object.hasOwn(entity.fields, entity.parent.field)) {
      throw new Error(`${entity.parent.field} is not a field of ${name}`);
    }
    const list = children.get(entity.parent.entity) ?? [];
    list.push({ entity: name, column: toColumn(entity.parent.field) });
    children.set(entity.parent.entity, list);
  }

  const stream = events
    ? createEventStream<`sync:${string}`, typeof eventSchema>(events, {
        schema: eventSchema,
      })
    : undefined;

  /** The changes made in a transaction, and the revision they got to. */
  interface ChangeLog {
    revision: number;
    changes: RowChange[];
    /** The operations that made them, also those that changed nothing. */
    operationIds: Set<string>;
  }

  /** Takes the next revision. `saveOperations` writes the change to the log. */
  function record(log: ChangeLog, change: RowChange) {
    log.revision += 1;
    log.changes.push(change);
  }

  /** The IDs that are applied already. The space must be locked. */
  async function findApplied(spaceId: string, operationIds: string[]) {
    if (operationIds.length === 0) {
      return new Set<string>();
    }
    const rows = await postgres.all<{ id: string }>(sql`
      select operation_id as id from sync_engine_operations
      where space_id = ${spaceId} and operation_id = any(${operationIds})
    `);
    return new Set(rows.map((row) => row.id));
  }

  /**
   * Saves the IDs of the operations, their changes and the new revision, in
   * one statement for all of them. It can wait until all are applied: other
   * writers to the space wait for its lock.
   */
  async function saveOperations(
    spaceId: string,
    start: number,
    log: ChangeLog,
  ) {
    // The log has one entry per row, with its last change.
    const last = new Map<string, { change: RowChange; revision: number }>();

    for (const [index, change] of log.changes.entries()) {
      last.set(`${change.entity}\0${change.id}`, {
        change,
        revision: start + index + 1,
      });
    }
    const logged = [...last.values()];

    await postgres.query(sql`
      with operations as (
        insert into sync_engine_operations (space_id, operation_id)
        select ${spaceId}, unnest(${[...log.operationIds]}::text[])
        on conflict do nothing
      ), changes as (
        insert into sync_engine_changes (space_id, entity, entity_id, revision, deleted)
        select ${spaceId}, * from unnest(
          ${logged.map(({ change }) => change.entity)}::text[],
          ${logged.map(({ change }) => change.id)}::text[],
          ${logged.map(({ revision }) => revision)}::bigint[],
          ${logged.map(({ change }) => change.deleted)}::boolean[]
        )
        on conflict (space_id, entity, entity_id) do update
        set revision = excluded.revision, deleted = excluded.deleted
      )
      update sync_engine_spaces set revision = ${log.revision}
      where space_id = ${spaceId} and revision <> ${log.revision}
    `);
  }

  /**
   * The row in the space, deleted or not. A row that is gone from the table
   * is still deleted when the change log says so (see `prune`). Null if the
   * space has no such row, also when another space has it: what clients are
   * told must not show which IDs other spaces use.
   */
  async function findRow(name: string, id: string, spaceId: string) {
    return postgres.first<{ deleted: boolean }>(sql`
      select deleted_at is not null as deleted
      from ${sql.identifier(entities[name].table)}
      where id = ${id} and ${space} = ${spaceId}
      union all
      select true as deleted from sync_engine_changes
      where space_id = ${spaceId} and entity = ${name}
        and entity_id = ${id} and deleted
      -- The row itself goes before the log, if it is not deleted.
      order by deleted limit 1
    `);
  }

  function assignColumns(
    target: { [column: string]: unknown },
    source: Record<string, unknown> | void,
  ) {
    for (const [column, value] of Object.entries(source ?? {})) {
      if (value !== undefined && column !== 'id' && column !== spaceColumn) {
        target[column] = value;
      }
    }
    return target;
  }

  async function toColumns(entity: EntityConfig<Context>, data: object) {
    const raw: { [column: string]: unknown } = {};
    const fields: Record<string, unknown> = {};
    const issues: string[] = [];

    for (const [field, value] of Object.entries(data)) {
      if (!Object.hasOwn(entity.fields, field) || value === undefined) {
        // Unknown fields come from newer or older clients, or are read-only.
        continue;
      }
      const result = await validate(entity.fields[field], value);
      if (result.issues) {
        issues.push(
          `${field} ${result.issues.map((issue) => issue.message).join(', ')}`,
        );
      } else {
        raw[toColumn(field)] = result.value;
        fields[field] = result.value;
      }
    }
    if (issues.length) {
      throw new Rejection(issues.join('; '));
    }
    return { columns: assignColumns({}, raw), fields };
  }

  /** False if the parent is deleted. Throws if it isn't in the space. */
  async function checkParent(
    entity: EntityConfig<Context>,
    columns: { [column: string]: unknown },
    spaceId: string,
  ) {
    const parent = entity.parent;
    const parentId = parent && columns[toColumn(parent.field)];
    if (parentId == null) {
      return true;
    }
    const row = await findRow(parent!.entity, String(parentId), spaceId);
    if (!row) {
      throw new Rejection(`The ${parent!.entity} row does not exist`);
    }
    return !row.deleted;
  }

  async function deleteChildren(
    spaceId: string,
    name: string,
    parentIds: string[],
    log: ChangeLog,
  ) {
    for (const child of children.get(name) ?? []) {
      // One statement per child entity level.
      const rows = await postgres.all<{ id: string }>(sql`
        update ${sql.identifier(entities[child.entity].table)}
        set deleted_at = now(), updated_at = now()
        where ${sql.identifier(child.column)} = any(${parentIds})
          and ${space} = ${spaceId} and deleted_at is null
        returning id::text as id
      `);
      if (rows.length === 0) {
        continue;
      }
      const ids: string[] = [];

      for (const row of rows) {
        ids.push(row.id);
        record(log, {
          entity: child.entity,
          id: row.id,
          deleted: true,
          op: 'delete',
          fields: [],
        });
      }
      if (children.has(child.entity)) {
        await deleteChildren(spaceId, child.entity, ids, log);
      }
    }
  }

  async function applyOperation(
    spaceId: string,
    operation: ServerOperation,
    context: Context,
    log: ChangeLog,
  ) {
    // Checked here and not by the router, so that one bad operation is
    // rejected on its own instead of failing the whole push.
    const { op } = operation;
    if (op !== 'insert' && op !== 'update' && op !== 'delete') {
      throw new Rejection(`Unknown operation ${JSON.stringify(op)}`);
    }
    if (typeof operation.entity !== 'string') {
      throw new Rejection('entity must be a string');
    }
    const entity = entityConfig(operation.entity);
    if (!entity) {
      throw new Rejection(`Unknown entity ${operation.entity}`);
    }
    const checked = await validate(entity.id ?? defaultId, operation.id);
    if (checked.issues) {
      throw new Rejection(checked.issues.map((i) => i.message).join(', '));
    }
    const id = checked.value;
    const table = sql.identifier(entity.table);
    const beforeWrite = async (data: Record<string, unknown>) => {
      if (!entity.beforeWrite) {
        return undefined;
      }
      const row = await findRow(operation.entity, id, spaceId);
      const exists = row !== null && !row.deleted;
      return entity.beforeWrite({ spaceId, op, id, exists, data, context });
    };

    if (operation.op === 'delete') {
      const extra = assignColumns({}, await beforeWrite({}));
      const deleteAssignments = joinStatements(
        [
          ...Object.entries(extra).map(
            ([column, value]) =>
              sql`${sql.identifier(column)} = ${value as QueryValue}`,
          ),
          ...(Object.hasOwn(extra, 'deleted_at')
            ? []
            : [sql`deleted_at = now()`]),
          ...(Object.hasOwn(extra, 'updated_at')
            ? []
            : [sql`updated_at = now()`]),
        ],
        ', ',
      );
      const deleted = await postgres.first<{ id: string }>(sql`
        update ${table} set ${deleteAssignments}
        where id = ${id} and ${space} = ${spaceId} and deleted_at is null
        returning id
      `);
      if (deleted) {
        record(log, {
          entity: operation.entity,
          id: String(deleted.id),
          deleted: true,
          op: 'delete',
          fields: [],
        });
        await deleteChildren(
          spaceId,
          operation.entity,
          [String(deleted.id)],
          log,
        );
      }
      // Otherwise the row is gone, deleted or in another space: the same to
      // the client.
      return;
    }

    const data: unknown = operation.data ?? {};
    if (typeof data !== 'object' || Array.isArray(data)) {
      throw new Rejection('data must be an object');
    }
    const { columns, fields } = await toColumns(entity, data!);
    // Read before `beforeWrite` gets the object, as it could change it.
    const fieldNames = Object.keys(fields);
    if (!(await checkParent(entity, columns, spaceId))) {
      // Deletion wins over writes from clients that missed it.
      return;
    }
    assignColumns(columns, await beforeWrite(fields));
    if (
      operation.op === 'insert' &&
      (await findRow(operation.entity, id, spaceId))?.deleted
    ) {
      // Deletion wins, also when the row is pruned and the ID is free again.
      return;
    }
    const assignments = joinStatements(
      [
        ...Object.keys(columns).map(
          (column) =>
            sql`${sql.identifier(column)} = ${
              operation.op === 'insert'
                ? sql`excluded.${sql.identifier(column)}`
                : (columns[column] as QueryValue)
            }`,
        ),
        ...(Object.hasOwn(columns, 'updated_at')
          ? []
          : [sql`updated_at = now()`]),
      ],
      ', ',
    );
    const row =
      operation.op === 'insert'
        ? await postgres.first<{ id: string; existed: boolean }>(sql`
            insert into ${table} ${sql.spreadInsert({
              ...entity.defaults?.(context),
              ...columns,
              id,
              [spaceColumn]: spaceId,
            })}
            on conflict (id) do update set ${assignments}
            where ${table}.${space} = ${spaceId} and ${table}.deleted_at is null
            -- The subquery sees the table as it was before this statement.
            returning id, exists (
              select 1 from ${table} earlier where earlier.id = ${id}
            ) as existed
          `)
        : await postgres.first<{ id: string; existed: boolean }>(sql`
            update ${table} set ${assignments}
            where id = ${id} and ${space} = ${spaceId} and deleted_at is null
            returning id, true as existed
          `);
    if (row) {
      record(log, {
        entity: operation.entity,
        id: String(row.id),
        deleted: false,
        op: row.existed ? 'update' : 'insert',
        fields: fieldNames,
      });
    } else if (operation.op === 'insert') {
      // Another space has the row: one deleted in this space returned above.
      // IDs are unique across spaces, so this can't be hidden. Use random
      // IDs, and don't say where the ID is used.
      throw new Rejection('The ID is already in use');
    }
    // Otherwise it is an update of a row that is deleted (deletion wins), gone
    // or in another space.
  }

  /**
   * Runs `work` with the space locked, saves the revision it got to, and
   * tells clients and `onChange` about the changes.
   */
  async function write(
    spaceId: string,
    context: Context | undefined,
    work: (log: ChangeLog) => Promise<void>,
  ): Promise<{ revision: number }> {
    const { revision, changes } = await postgres.transaction(async () => {
      // Writers to a space take turns, so revisions follow commit order.
      await postgres.query(sql`
        insert into sync_engine_spaces (space_id) values (${spaceId}) on conflict do nothing
      `);
      const row = await postgres.get<{ revision: string }>(sql`
        select revision from sync_engine_spaces where space_id = ${spaceId} for update
      `);
      const start = Number(row.revision);
      const log: ChangeLog = {
        revision: start,
        changes: [],
        operationIds: new Set(),
      };
      await work(log);
      if (log.operationIds.size) {
        await saveOperations(spaceId, start, log);
      } else if (log.revision !== start) {
        await postgres.query(sql`
          update sync_engine_spaces set revision = ${log.revision} where space_id = ${spaceId}
        `);
      }
      return log;
    });
    if (changes.length) {
      // In the caller's transaction, wait for its commit, so clients do not
      // pull before the changes are there, or changes that are rolled back.
      await postgres.onCommit(async () => {
        // The changes are saved. Clients still pick them up when they poll.
        try {
          await stream?.publish(`sync:${spaceId}`, { revision });
        } catch (error) {
          getLogger().error(error as Error);
        }
        try {
          await onChange?.({ spaceId, revision, context, changes });
        } catch (error) {
          getLogger().error(error as Error);
        }
      });
    }
    return { revision };
  }

  /**
   * Applies operations in order, each on its own: a rejected operation does
   * not stop the others. Use it for server-side writes too (imports, jobs),
   * so clients pull the changes. Called inside another transaction, it
   * notifies clients when that transaction commits.
   */
  async function apply(
    spaceId: string,
    operations: ServerOperation[],
    context: Context,
  ): Promise<PushResponse> {
    const rejected: PushResponse['rejected'] = [];
    const { revision } = await write(spaceId, context, async (log) => {
      const applied = await findApplied(
        spaceId,
        operations.flatMap(({ operationId }) =>
          operationId != null && !getIdIssue(operationId) ? [operationId] : [],
        ),
      );

      for (const operation of operations) {
        const operationId = operation.operationId ?? randomUUID();
        const before = { revision: log.revision, changes: log.changes.length };
        try {
          const issue = getIdIssue(operationId);
          if (issue) {
            throw new Rejection(issue);
          }
          if (applied.has(operationId) || log.operationIds.has(operationId)) {
            continue;
          }
          await postgres.transaction(() =>
            applyOperation(spaceId, operation, context, log),
          );
          log.operationIds.add(operationId);
        } catch (error) {
          log.revision = before.revision;
          log.changes.length = before.changes;
          if (!isRejection(error)) {
            throw error;
          }
          rejected.push({ operationId, reason: getReason(error) });
        }
      }
    });
    return { revision, rejected };
  }

  /**
   * Marks rows as changed, so clients pull them: for rows written without
   * the engine (SQL, an admin tool, a backfill). A row that isn't in the
   * space any more is pulled as deleted. Without `rows`, it is every row of
   * every entity in the space.
   */
  async function touch(
    spaceId: string,
    rows?: { entity: string; id: string }[],
  ): Promise<{ revision: number }> {
    const ids = new Map<string, string[] | undefined>();

    for (const row of rows ?? []) {
      if (!entityConfig(row.entity)) {
        throw new Error(`Unknown entity ${row.entity}`);
      }
      let list = ids.get(row.entity);
      if (!list) {
        list = [];
        ids.set(row.entity, list);
      }
      list.push(row.id);
    }
    if (!rows) {
      Object.keys(entities).forEach((name) => ids.set(name, undefined));
    }
    const { revision } = await write(spaceId, undefined, async (log) => {
      for (const [name, list] of ids) {
        const table = sql.identifier(entities[name].table);
        const source = list
          ? sql`
              select wanted.id, found.id is null or found.deleted_at is not null as deleted
              from (select distinct unnest(${list}::text[]) as id) wanted
              left join ${table} found
                on found.id::text = wanted.id and found.${space} = ${spaceId}
            `
          : sql`
              select id::text as id, deleted_at is not null as deleted
              from ${table} where ${space} = ${spaceId}
              union all
              -- Rows clients have that were deleted or moved away with SQL.
              select logged.entity_id as id, true as deleted
              from sync_engine_changes logged
              where logged.space_id = ${spaceId} and logged.entity = ${name}
                and not logged.deleted
                and not exists (
                  select 1 from ${table} found
                  where found.id::text = logged.entity_id and found.${space} = ${spaceId}
                )
            `;
        // One statement per entity, with the revisions numbered in it.
        const logged = await postgres.all<{ id: string; deleted: boolean }>(sql`
          insert into sync_engine_changes (space_id, entity, entity_id, revision, deleted)
          select spaces.space_id, ${name}::text, source.id,
            ${log.revision}::bigint + row_number() over (), source.deleted
          from (${source}) source, sync_engine_spaces spaces
          where spaces.space_id = ${spaceId}
          on conflict (space_id, entity, entity_id) do update
          set revision = excluded.revision, deleted = excluded.deleted
          returning entity_id as id, deleted
        `);
        log.revision += logged.length;
        for (const row of logged) {
          log.changes.push({ entity: name, ...row, op: 'touch', fields: [] });
        }
      }
    });
    return { revision };
  }

  /**
   * Deletes the IDs of operations applied before `before`. Run it now and
   * then, with a date older than any client could still retry a push from
   * (e.g. 90 days ago): an operation retried after that is applied again.
   *
   * With `deletedRows`, it also deletes the rows that were soft-deleted
   * before `before` from the entity tables, in all spaces. This can't be
   * undone. Their entries in the change log are kept, so clients still hear
   * that the rows are gone, and an old insert doesn't bring them back. Rows
   * the log doesn't know are deleted (`deleted_at` set with SQL) are kept
   * until `touch` logs them.
   *
   * It is one statement, so an error, like a foreign key that still points at
   * a row, means that nothing was deleted.
   */
  async function prune({
    before,
    deletedRows = false,
  }: {
    before: Date;
    deletedRows?: boolean;
  }) {
    // All entities at once, so foreign keys between them are checked after
    // both the parents and the children are gone.
    const tables = deletedRows ? Object.entries(entities) : [];
    const deletes = tables.map(
      ([name, { table }], index) => sql`,
        ${sql.identifier(`gone_${index}`)} as (
          delete from ${sql.identifier(table)} gone
          using sync_engine_changes logged
          where gone.deleted_at < ${before}
            and logged.deleted and logged.entity = ${name}
            -- As text, since the columns can have different types.
            and logged.space_id::text = gone.${space}::text
            and logged.entity_id = gone.id::text
          returning 1
        )`,
    );
    const counts = tables.map(
      (_, index) =>
        sql` + (select count(*) from ${sql.identifier(`gone_${index}`)})`,
    );

    const { operations, rows } = await postgres.get<{
      operations: string;
      rows: string;
    }>(sql`
      with gone_operations as (
        delete from sync_engine_operations where created_at < ${before} returning 1
      )${joinStatements(deletes, '')}
      select (select count(*) from gone_operations) as operations,
        0${joinStatements(counts, '')} as rows
    `);
    return { operations: Number(operations), rows: Number(rows) };
  }

  /**
   * The space and a page of its change log after `since`, or from the start
   * when the client must start over. Both are read in one statement, so they
   * are from the same snapshot.
   */
  async function readLog(
    spaceId: string,
    since: number,
    epoch: number | undefined,
  ): Promise<LogPage> {
    const readAfter = async (from: number) => {
      const rows = await postgres.all<{
        space_revision: string;
        epoch: number;
        entity: string | null;
        entity_id: string;
        revision: string;
        deleted: boolean;
      }>(sql`
        select s.revision as space_revision, s.epoch,
          c.entity, c.entity_id, c.revision, c.deleted
        from sync_engine_spaces s
        left join lateral (
          select entity, entity_id, revision, deleted from sync_engine_changes
          where space_id = s.space_id and revision > ${from}
            ${from === 0 ? sql`and not deleted` : sql``}
          order by revision limit ${pageSize + 1}
        ) c on true
        where s.space_id = ${spaceId}
        order by c.revision
      `);
      // One row without a change when the log has nothing after `from`
      const entries = rows.flatMap(({ entity, entity_id, revision, deleted }) =>
        entity === null ? [] : [{ entity, entity_id, revision, deleted }],
      );
      return {
        revision: Number(rows[0]?.space_revision ?? 0),
        epoch: rows[0]?.epoch ?? 0,
        entries: entries.slice(0, pageSize),
        hasMore: entries.length > pageSize,
      };
    };

    // A larger number may not fit in a bigint. No revision gets that high, so
    // it is a reset either way.
    const log = await readAfter(Math.min(since, Number.MAX_SAFE_INTEGER));
    // A cursor from the future means the database was restored from a backup.
    const reset =
      since > log.revision || (epoch !== undefined && epoch !== log.epoch);
    return reset && since !== 0
      ? { ...(await readAfter(0)), from: 0, reset }
      : { ...log, from: since, reset };
  }

  /**
   * The rows of the changes, by entity and ID. With `state`, only while the
   * space has that revision and epoch. It stops when it does not find them all.
   */
  async function loadRows(
    spaceId: string,
    entries: LogEntry[],
    state?: Pick<LogPage, 'revision' | 'epoch'>,
  ) {
    const ids = new Map<string, string[]>();

    for (const entry of entries) {
      if (!entry.deleted && entityConfig(entry.entity)) {
        let list = ids.get(entry.entity);
        if (!list) {
          list = [];
          ids.set(entry.entity, list);
        }
        list.push(entry.entity_id);
      }
    }
    const rows = new Map<string, Map<string, Row>>();

    for (const [name, list] of ids) {
      const entity = entities[name];
      const columns = joinStatements(
        [
          sql`id`,
          ...Object.keys({ ...entity.fields, ...entity.readonly }).map(
            (field) =>
              sql`${sql.identifier(toColumn(field))} as ${sql.identifier(field)}`,
          ),
        ],
        ', ',
      );
      const found = await postgres.all<Row>(sql`
        select ${columns} from ${sql.identifier(entity.table)}
        where ${space} = ${spaceId} and deleted_at is null and id = any(${list})
          ${
            state
              ? sql`and exists (
                  select 1 from sync_engine_spaces
                  where space_id = ${spaceId}
                    and revision = ${state.revision} and epoch = ${state.epoch}
                )`
              : sql``
          }
      `);
      rows.set(
        name,
        new Map(
          found.map((row) => [String(row.id), { ...row, id: String(row.id) }]),
        ),
      );
      if (state && found.length < list.length) {
        break;
      }
    }
    return rows;
  }

  function toPullResponse(
    log: LogPage,
    rows: Map<string, Map<string, Row>>,
  ): PullResponse {
    const changes: Change[] = [];

    for (const entry of log.entries) {
      if (!entityConfig(entry.entity)) {
        continue;
      }
      const data = entry.deleted
        ? undefined
        : rows.get(entry.entity)!.get(entry.entity_id);
      if (data) {
        changes.push({
          entity: entry.entity,
          id: entry.entity_id,
          op: 'upsert',
          data,
        });
      } else if (log.from > 0) {
        // A client starting from scratch has nothing to delete.
        changes.push({
          entity: entry.entity,
          id: entry.entity_id,
          op: 'delete',
        });
      }
    }
    const last = Number(log.entries.at(-1)?.revision ?? log.from);
    return {
      changes,
      cursor: log.hasMore ? last : Math.max(last, log.revision),
      epoch: log.epoch,
      hasMore: log.hasMore,
      ...(log.reset ? { reset: true } : {}),
    };
  }

  /**
   * Changes after `since`, as the current state of each changed row. A row
   * that changed many times is sent once.
   */
  async function pull(
    spaceId: string,
    since: number,
    epoch?: number,
  ): Promise<PullResponse> {
    const read = async (): Promise<PullResponse> => {
      const log = await readLog(spaceId, since, epoch);
      return toPullResponse(log, await loadRows(spaceId, log.entries));
    };
    if (postgres.getCurrentTransaction()) {
      return read();
    }

    // Each write through the engine gives the space a new revision, in the
    // same transaction, and a migration bumps the epoch. So rows read while
    // both are as in the log are from the same state, without a transaction
    // around the reads.
    const log = await readLog(spaceId, since, epoch);
    const rows = await loadRows(spaceId, log.entries, log);
    const foundAll = log.entries.every(
      (entry) =>
        entry.deleted ||
        !entityConfig(entry.entity) ||
        rows.get(entry.entity)?.has(entry.entity_id),
    );
    if (foundAll) {
      return toPullResponse(log, rows);
    }

    // Somebody wrote to the space in between, or a row is gone without the
    // engine. Read it all again from one snapshot.
    return postgres.transaction(async () => {
      await postgres.query(
        'set transaction isolation level repeatable read read only',
      );
      return read();
    });
  }

  async function parseSpaceId(value: unknown) {
    const result = await validate(spaceIdSchema, value);
    if (result.issues) {
      throw BadRequest({
        spaceId: result.issues.map((issue) => issue.message),
      });
    }
    return result.value;
  }

  const pushBody = jsonSchema<Operation[]>({
    type: 'array',
    maxItems: batchSize,
    items: {
      type: 'object',
      // The rest is checked per operation, so a bad one is rejected on its
      // own and the others in the push are applied.
      required: ['operationId'],
      properties: { operationId: { type: 'string' } },
    },
  });

  const router = createRouter();

  router.get(
    '/:spaceId',
    { query: pullQuery, response: pullResponse },
    async (req) => {
      const spaceId = await parseSpaceId(req.params.spaceId);
      await authorize({ spaceId, access: 'read', req });
      const { since, epoch } = req.query;
      return pull(
        spaceId,
        Number(since ?? 0),
        epoch === undefined ? undefined : Number(epoch),
      );
    },
  );

  router.post(
    '/:spaceId',
    { request: pushBody, response: pushResponse },
    async (req) => {
      const spaceId = await parseSpaceId(req.params.spaceId);
      const context = await authorize({ spaceId, access: 'write', req });
      return apply(spaceId, req.body, context);
    },
  );

  /**
   * Streams change events for the space `getSpaceId` picks from the request,
   * for apps that need the stream on a route of their own.
   */
  function eventStream(getSpaceId: (req: Request) => unknown) {
    if (!stream) {
      throw new Error('eventStream needs the events option');
    }
    return stream.sse({
      async channels(req) {
        const spaceId = await parseSpaceId(getSpaceId(req));
        await authorize({ spaceId, access: 'read', req });
        return [`sync:${spaceId}`];
      },
    });
  }

  if (stream) {
    router.get(
      '/:spaceId/events',
      {},
      eventStream((req) => req.params.spaceId),
    );
  }

  return {
    entities,
    /** Mount after a JSON body parser, e.g. at `/api/v1/sync`. */
    router,
    apply,
    pull,
    touch,
    prune,
    eventStream,
    /** Ends open event streams, for graceful shutdown. */
    async close() {
      await stream?.close();
    },
  };
}
