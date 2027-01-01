# @devmoods/sync-engine

Offline-first sync between Postgres and browser clients. Reads and writes are
local and instant; edits are pushed in the background, and changes from others
are pulled when the server announces them over server-sent events.

- **Server** (`@devmoods/sync-engine/server`): a router for `@devmoods/express-extras`
  that applies operations to your tables and serves changes.
- **Client** (`@devmoods/sync-engine/client`): a local copy per space in
  `localStorage`, IndexedDB or a store of your own, an outbox, and the sync
  loop. No framework needed.
- **React** (`@devmoods/sync-engine/react`): `useRows` and `useSyncStatus`.

## Concepts

- A **space** is the unit of sync and access control: a shopping list, a
  household, a project. Clients sync one space at a time, and each space has
  its own revision counter.
- An **entity** is a synced table, like `items`. Every row has a string ID
  chosen by the client that creates it (a random UUID by default). IDs are never
  reused.
- An **operation** is a local edit: `insert`, `update` (only the given fields)
  or `delete`. Concurrent edits to different fields of a row are both kept; for
  the same field, the last one to reach the server wins. A delete wins over any
  edit that didn't know about it.
- A **pull** returns the rows that changed since the client's cursor, as they
  are now. A row that changed a hundred times is sent once.

## Server

### Tables

Add the engine's tables to a migration. They are in `syncTables`:

```sql
create table sync_engine_spaces (
  space_id text primary key,
  revision bigint not null default 0,
  epoch integer not null default 0
);

create table sync_engine_changes (
  space_id text not null references sync_engine_spaces (space_id) on delete cascade,
  entity text not null,
  entity_id text not null,
  revision bigint not null,
  deleted boolean not null,
  primary key (space_id, entity, entity_id)
);

create unique index sync_engine_changes_revision on sync_engine_changes (space_id, revision);

create table sync_engine_operations (
  space_id text not null references sync_engine_spaces (space_id) on delete cascade,
  operation_id text not null,
  created_at timestamptz not null default now(),
  primary key (space_id, operation_id)
);
```

The `space_id` columns are text so that any ID type works. Make them the type
of your spaces' IDs (e.g. `uuid`) if you want `sync_engine_spaces` to reference
your spaces table.

Each entity table needs an `id` primary key, a space column (`space_id` unless
you set `spaceColumn`), `updated_at` and a nullable `deleted_at`. Fields are
stored in snake_cased columns (`thingId` in `thing_id`), with values as
node-postgres sends them: objects as JSON, arrays as Postgres arrays (so wrap
an array in an object for a `jsonb` column):

```sql
create table items (
  id text primary key,
  list_id text not null references lists (id) on delete cascade,
  name text not null,
  needed boolean not null default true,
  created_by uuid references users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);

create index items_list_id on items (list_id);
```

### The engine

```ts
import { RedisEventStreamBackend } from '@devmoods/express-extras';
import {
  createSyncEngine,
  type InferEntities,
} from '@devmoods/sync-engine/server';
import { type } from 'arktype';

export const sync = createSyncEngine({
  postgres,
  events: new RedisEventStreamBackend(redis),
  spaceColumn: 'list_id',
  // Throw to deny access. The result is the `context` of the hooks.
  async authorize({ spaceId, access, req }) {
    const user = auth.useCurrentUser()!;
    await requireListMember(spaceId, user.id);
    return { userId: user.id };
  },
  entities: {
    items: {
      table: 'items',
      // Only these fields can be written by clients.
      fields: {
        name: type('0 < string <= 200'),
        needed: type('boolean'),
      },
      // Columns for new rows that clients can't set.
      defaults: ({ userId }) => ({ created_by: userId }),
    },
  },
});

export type Entities = InferEntities<typeof sync>;
// { items: { id: string; name: string; needed: boolean } }
```

Mount the router after a JSON body parser:

```ts
api.use(jsonParser());
api.use('/sync', auth.middleware(), sync.router);
```

It serves `GET /sync/:spaceId?since=&epoch=` (pull), `POST /sync/:spaceId`
(push) and, with `events`, `GET /sync/:spaceId/events`. Call `sync.close()` on
shutdown to end open event streams. Without `events`, clients still sync on
focus, when coming online and every 30 seconds.

After authorization, a pull reads the space and a page of its change log in
one query, or two when the client must start over. With nothing new, that is
enough. Otherwise it takes one more query for each entity with rows to send.
Those only give rows while the space still has the same revision and epoch, so
a page never mixes rows from before and after a write that changes one of
them. If a write came in between, or a row is gone without the engine, the
server reads the page again in a repeatable read transaction. `pull()` inside
your own transaction does not start another.

To serve the event stream on a route of your own, e.g. an older URL:

```ts
router.get(
  '/stream',
  {},
  sync.eventStream((req) => req.query.listId),
);
```

Options:

- `entities.*.id`: a validator for row IDs. Defaults to 1–128 characters. Use
  `type('string.uuid')` if the column is a `uuid`.
- `entities.*.parent`: `{ entity: 'projects', field: 'projectId' }`. Deleting a
  project deletes its rows here, and writes to a row of a deleted project are
  dropped. Writes that point at a project in another space are rejected. The
  parent may be the entity itself, for a tree like folders in folders.
- `entities.*.readonly`: columns clients can read but not write, e.g.
  `{ createdBy: type('string | null') }` for a `created_by` column. The
  validators only give the types. They are optional in the row type, since a
  row the client just made doesn't have them until it is pulled.
- `entities.*.beforeWrite`: see [Rules for writes](#rules-for-writes).
- `onChange`: called after changes are saved, see
  [Who changed what](#who-changed-what).
- `spaceId`: a validator for space IDs. Defaults to 1–128 characters.
- `pageSize` (500) and `batchSize` (100).

An operation that can never succeed (unknown entity, a field that fails its
validator, an insert with an ID another space uses, a database constraint error
or an exception raised by a trigger) is rejected on its own: the rest of the
push is applied, and the client drops it. For a database error, `onReject` gets
the message without the `detail`, which can have the whole row.

To a space, a row in another space is a row that doesn't exist: an update or
delete of it does nothing, and a write that points at it as the parent is
rejected with `The <entity> row does not exist`. So clients can't tell which
IDs other spaces use. IDs are unique across spaces, though, so an insert of an
ID that is taken is rejected (`The ID is already in use`), and that shows the
ID exists. Use random IDs, like UUIDs, which clients can't guess.

### Rules for writes

`beforeWrite` runs before each insert, update and delete, in the same
transaction. Throw a `Rejection` to refuse the write. Return columns to write
along with it:

```ts
import { Rejection } from '@devmoods/sync-engine/server';

items: {
  table: 'items',
  fields: { name: type('0 < string <= 200'), needed: type('boolean') },
  readonly: { createdBy: type('string | null') },
  async beforeWrite({ spaceId, op, id, exists, data, context }) {
    // `exists`: the row is in the space and not deleted.
    if (exists && !(await isOwner(spaceId, context.userId))) {
      throw new Rejection('Only the owner can change or delete items');
    }
    // Derived columns. `data` has the validated fields being written.
    return op === 'delete' ? undefined : { updated_by: context.userId };
  },
},
```

Decide by `exists`, not by `op`. An insert of a row that exists updates it,
with the returned columns too, and any client can send one. Older clients
also did it by themselves, when they merged an edit into an insert they had
sent. So a rule for updates must cover inserts of existing rows, and a column
like `created_by` should only be returned when `exists` is false (or set
with `defaults`). An update or delete of a row that is gone, or in another
space, has `exists` false and does nothing.

Columns returned by `beforeWrite` are written on deletes too (e.g.
`deleted_by`), and returning `deleted_at` or `updated_at` overrides the default
`now()` timestamp. Return `undefined` (or omit a column) when you don't want to
change it on a delete.

It is not called for children deleted with their parent.

### Who changed what

`onChange` runs after changes are saved. Use it for side effects such as push
notifications:

```ts
async onChange({ spaceId, context, changes }) {
  const added = changes.filter(
    (change) => change.entity === 'items' && change.op === 'insert',
  );
  // No user: `touch`, or an `apply` from a job.
  if (!context?.userId || added.length === 0) {
    return;
  }
  // Your own function. A row can be deleted again before it is read.
  await notifyMembers(spaceId, {
    except: context.userId,
    itemIds: added.map((change) => change.id),
  });
},
```

- `context`: what `authorize` returned for the push, or what `apply` was given.
  It is `undefined` for `touch`.
- `revision`: the revision of the space after the changes.
- `changes`: `{ entity, id, deleted, op, fields }` for each write, in order. A
  row written twice is there twice.
  - `op`: what happened to the row: `insert`, `update`, `delete` or `touch`. An
    insert of a row that exists is an `update`. Children deleted with their
    parent are there too, after the parent.
  - `fields`: the names of the fields in the insert or update, also those that
    got the value they had. Columns from `defaults` and `beforeWrite` are not
    there. Empty for `delete` and `touch`.

Edits that did nothing (rejected, sent again, or to a deleted row) are not
there, and with no changes `onChange` is not called. An error in it is logged
and doesn't fail the write. The push is answered after it is done, so keep it
fast.

### Writing from the server

Imports, jobs and admin tools should write through the engine too, so clients
pull the changes:

```ts
const { rejected } = await sync.apply(
  listId,
  [
    {
      entity: 'items',
      id: randomUUID(),
      op: 'insert',
      data: { name: 'Milk', needed: true },
    },
  ],
  { userId: null },
);
```

`apply` runs in a transaction (a savepoint inside yours) and notifies clients
when it's done. Inside your own transaction, that is when it commits, with
`postgres.onCommit()`. If it is rolled back, clients are not told.

**Migration:** this needs an `@devmoods/express-extras` that has `postgres.onCommit()` (newer than 0.78.2). `onChange` in your own transaction now runs after the commit, on its own connection, not in your transaction.

`apply` and a push save the operation IDs, the change log and the new revision
once, after the last operation. SQL in `beforeWrite` or a trigger sees the rows
written so far, but not yet those entries in the `sync_engine_*` tables.

Rows written some other way (SQL, a backfill, an admin panel) are not seen by
clients. `touch` marks them as changed, so clients pull them. Call it in the
transaction that writes the rows. Otherwise a pull between the two can have
some of the new rows and not the others. If the engine has already seen all the
rows, you can bump the epoch in that transaction instead.

```ts
// These rows. One that is gone from the space is pulled as deleted.
await sync.touch(listId, [{ entity: 'items', id }]);
// Every row of every entity in the space, and as deleted the ones clients
// have that are gone.
await sync.touch(listId);
```

### Housekeeping

The engine remembers the ID of every operation it applied, so a retried push
is not applied twice. Delete the old ones now and then, e.g. in a daily job:

```ts
await sync.prune({ before: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000) });
```

Pick a date older than any client could still retry a push from. An operation
that is retried after its ID is deleted is applied again.

A delete only sets `deleted_at`, so the row stays in the table with all its
data. Pass `deletedRows` to also delete the rows that were deleted before that
date, in all spaces and entities:

```ts
const { operations, rows } = await sync.prune({
  before: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000),
  deletedRows: true,
});
```

- This can't be undone.
- The entity, the ID and the revision of a row stay in `sync_engine_changes`.
  So devices that were offline still hear that the row is gone, and an old
  insert from one of them doesn't bring it back.
- A row that got its `deleted_at` with SQL is kept until you call `touch` for
  it, since clients have not heard of the delete.
- Only the tables in `entities` are pruned. A foreign key from another table
  decides what happens to the rows there: with `on delete cascade` they are
  deleted too. If a foreign key doesn't allow a delete, `prune` throws and
  nothing is deleted.
- The same goes for a foreign key between two entities, if the child is not
  deleted: it has no `parent`, or the parent was deleted with SQL. With
  `on delete cascade` the child is then deleted, and clients are not told.
  Delete the children through the engine first, or call `touch` for the space
  after the prune.
- Children are only deleted with their parent if the entity has `parent`. The
  other rows in a space stay when a row that stands for the whole space is
  deleted.

## Client

```ts
import { createSyncClient, SyncHttpError } from '@devmoods/sync-engine/client';

import { type Entities } from '../api/sync.js';

export const sync = createSyncClient<Entities>({
  name: 'shopping',
  url: '/api/v1/sync',
  onError(error) {
    if (error instanceof SyncHttpError && error.status === 401) {
      // The session expired.
    }
  },
});
```

Edits apply locally right away and are pushed shortly after:

```ts
const item = await sync.insert(listId, 'items', { name: 'Milk', needed: true });
await sync.update(listId, 'items', item.id, { needed: false });
await sync.delete(listId, 'items', item.id);

// Several edits in one local write:
await sync.mutate(listId, (tx) => {
  for (const item of tx.rows('items')) {
    tx.update('items', item.id, { needed: false });
  }
});
```

Pass only the fields you change to `update`. That is what lets two people edit
different fields of a row at the same time.

The first `sync.get()` or `sync.rows()` after a space is loaded or written
groups its local edits by entity. Each entity gets its edits in order when
you first read it. Reading a list can skip applying edits to its items.

### Where the data is kept

By default each space is kept in `localStorage`. It holds a few MB, and the
rows are there on the first render. For more data, use IndexedDB:

```ts
import { createSyncClient, indexedDBStore } from '@devmoods/sync-engine/client';

export const sync = createSyncClient<Entities>({
  name: 'shopping',
  url: '/api/v1/sync',
  store: indexedDBStore('shopping'),
});
```

IndexedDB answers with promises, so a space has no rows until it is read,
right after the first render. Until then `loaded` and `pulled` are false and
`pending` is zero. Wait for the read before you use the count, for example
before logging out.

```ts
await sync.load(listId);
const { pending } = sync.status(listId);
```

Other tabs hear of writes over a `BroadcastChannel`.

Anything else, e.g. AsyncStorage or SQLite, can be a store. Each method may
return a promise:

```ts
import { type SyncStore } from '@devmoods/sync-engine/client';

const store: SyncStore = {
  // A copy of what was stored, or undefined.
  get: async (spaceId) => parse(await db.read(spaceId)),
  // Plain objects, arrays, strings, numbers, booleans and null.
  set: (spaceId, value) => db.write(spaceId, JSON.stringify(value)),
  delete: (spaceId) => db.remove(spaceId),
  keys: () => db.list(),
  // Optional: tell the client when another tab or process wrote a space.
  // Return a function that stops it.
  subscribe: (listener) => db.onChange((spaceId) => listener(spaceId)),
  // Optional: called by `sync.close()`.
  close: () => db.close(),
};
```

To move an app that is in use from `localStorage` to IndexedDB, bring in
what devices have with `fromStore`. The rows show at once and unsent edits
are kept:

```ts
import {
  fromStore,
  indexedDBStore,
  localStorageStore,
} from '@devmoods/sync-engine/client';

createSyncClient<Entities>({
  name: 'shopping',
  url: '/api/v1/sync',
  store: indexedDBStore('shopping'),
  migrate: fromStore(localStorageStore('shopping')),
});
```

### React

```tsx
import { useRows, useSyncStatus } from '@devmoods/sync-engine/react';

function List({ listId }: { listId: string }) {
  const items = useRows(sync, listId, 'items');
  const { status, pending, pulled } = useSyncStatus(sync, listId);
  if (!pulled && items.length === 0) {
    return <Skeleton />;
  }
  // ...
}
```

The hooks keep the space in sync while mounted: they sync on mount, on server
events, on focus, when coming online and every 30 seconds. Components share one
connection per space. `status` is `offline`, `error`, `syncing`, `pending` or
`synced`. `pending` counts edits the server has not confirmed yet, including
those still waiting for a push reply. Repeated calls to `sync.status` reuse
the count until the client writes or reloads the space or the outbox grows.
`pulled` is false until the space has been pulled once on this device.
`loaded` is false until the space is read from the store. Rows are not sorted.

The hooks accept a missing space ID (`null` or `undefined`) and return no rows
until there is one.

Without React, `sync.connect(spaceId)` keeps a space in sync until you call the
function it returns, and `sync.rows`, `sync.status` and `sync.subscribe` read
it.

`sync.clear()` removes all local data, including edits not yet sent (e.g. on
logout). `sync.clear(spaceId)` removes one space (e.g. when the user leaves
it). Both return a promise that resolves once the store is cleared. Syncs
that are running or scheduled stop, and what a running sync in another tab
writes after that is removed too. A space that is still open, here or in
another tab, syncs again later. If the server refuses it then, an empty
entry with the space ID is stored, but no rows. With `migrate`, `clear` also
calls `remove`, and with its optional `keys`, clears spaces not brought in
yet too. With a store that answers with promises, wait for `clear()` before
writing to a space this tab hasn't read yet.

Edits to a space that isn't open are sent too: when the device comes online,
when any space is connected, and again every 30 seconds after a network or
server error. `sync.syncPending()` does it on demand.

`await sync.close()` stops the client, e.g. in tests or when an app makes a
new one: it closes the connections, stops syncs that are running or
scheduled, removes its `window` listeners and closes the store. Reads and
edits still work, but nothing is sent. Unsent edits are kept for the next
client.

If the server can't take a push (400 or 413), the client sends it in smaller
parts. An operation that is too large on its own (413) is dropped and
reported through `onReject`, so it doesn't block the edits behind it.

If `authorize` throws `Forbidden()` for `write` but allows `read`, like for a
viewer or somebody who lost the right to edit, the client still pulls the
changes of others. The edits stay on the device: they show there, `status` is
`error`, `onError` gets a `SyncHttpError` with status 403, and each sync sends
them again, so the server gets them if the user may write again.
`sync.clear(spaceId)` drops them, with the rest of the space on the device.
Only a 403 works like this: after another error for the push, like a 401 or a
404, the client does not pull.

With React Query, don't wrap edits in mutations with the default
`networkMode`: React Query holds mutations back while offline, so the edit
wouldn't even reach the device. Use `networkMode: 'always'`, or call
`sync.insert` and friends directly.

### Bringing in data stored some other way

An app that kept data on the device before (an older sync, a cache) can hand
it to the client, so devices keep their data and unsent edits across the
upgrade:

```ts
createSyncClient<Entities>({
  name: 'shopping',
  url: '/api/v1/sync',
  migrate: {
    // The space as stored before, or undefined. Must not change anything.
    // May return a promise.
    read: (listId) => readOldCopy(listId), // { cursor?, pulled?, rows?, outbox? }
    // Called once it is saved in the client's own store.
    remove: (listId) => localStorage.removeItem(`old:${listId}`),
  },
});
```

The rows show at once, offline too. Pending operations are added to the
outbox with their IDs, so the server skips any it applied already. Pass
`cursor` only if it is one of this server's revisions; without it, the first
pull replaces the rows.

## Changing things after launch

Old clients keep running for a while after a deploy: open tabs, phones that
were offline, edits waiting in outboxes. The engine is built so that most
changes need no coordination.

- **Add a field.** Add the column (with a default, or nullable) and the field.
  Clients that don't know it never send it, and an update only writes the
  fields it has, so they don't overwrite it. Pulls serve current rows, so the
  field shows up for every row that changes. To get it for all rows at once,
  bump the client `version` (see below) in the release that starts using it.
- **Add an entity.** Add the table and the entity. Old clients store its rows
  without using them.
- **Tighten a validator.** Edits already in outboxes that fail it are rejected
  and dropped. Loosen first if that matters.
- **Rename or remove a field.** Add the new field, ship a client that writes
  it, and remove the old one once old clients are gone. The server ignores
  fields it doesn't know.
- **Change data with SQL** (a backfill, a fix). Clients don't see it until the
  rows change again. Bump the epoch in the same migration and every client
  pulls its spaces again on their next sync. Pending edits are kept:

  ```sql
  update sync_engine_spaces set epoch = epoch + 1;
  ```

  From code, `sync.touch(spaceId)` does it for one space, and also covers
  rows the engine has never seen.

- **Show a column clients can't write** (`created_by`, `created_at`). Add it
  to `readonly`. Old clients store it without using it.
- **Add a rule.** Put it in `beforeWrite`, or in a check constraint or
  trigger. Edits in outboxes that break it are rejected and dropped.

- **Change what the client stores**, e.g. it needs a new field on every row:
  bump `version` in `createSyncClient`. Each device drops its copy and pulls
  again, keeping edits not yet sent.
- **Restore a backup.** Then bump the epoch past every value it had since the
  backup (`epoch + 1` if nobody bumped it since). Every client then starts
  over and sends its unconfirmed edits again. Without the bump, only clients
  with a cursor from the future notice, and only until the space has that
  many revisions again.
- **Move a live app onto the engine.** See
  [DESIGN.md](./DESIGN.md#moving-a-deployed-app-onto-the-engine): an additive
  migration, a database bridge between the old and the new tables, the old API
  kept for old clients, and `migrate` for their local copies.

## Limits

- Every edit writes the whole space to the store again. `localStorage` holds
  a few megabytes per origin, so with it this suits spaces with thousands of
  rows, not millions. IndexedDB holds much more, but large spaces are still
  slow to write. Most syncs that find nothing new do not write: see
  [DESIGN.md](./DESIGN.md#design-decisions).
- The client aims for [batches](./DESIGN.md#design-decisions) of at most
  50 operations and about 64 KiB. A larger operation goes on its own and
  must fit in the server's JSON body limit (100 KiB by default with
  `jsonParser()`). Limit long text fields with their validators.
- Every row that was ever deleted keeps an entry in `sync_engine_changes`, and every
  operation one in `sync_engine_operations`. `sync.prune` deletes old
  operations, and deleted rows from your tables if you ask for it. Entries of
  deleted rows are kept.
- Writes that bypass the engine (SQL, an admin panel such as
  `@devmoods/postgres-admin`) aren't seen by clients until the row changes
  through the engine. Write through `sync.apply`, call `sync.touch`, or, for
  rows the engine has already seen, bump the epoch.

[DESIGN.md](./DESIGN.md) has the design decisions and the full list of known
shortcomings.
