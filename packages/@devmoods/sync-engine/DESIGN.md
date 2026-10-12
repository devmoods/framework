# Design notes

Why `@devmoods/sync-engine` works the way it does, what has been verified,
and what it doesn't do.

## Verdict

Before its first release, it replaced the hand-written sync of two existing
apps, and each app's sync code shrank to a configuration. It suits apps where
a small group shares a space of up to a few thousand records and "last writer
wins, per field" settles conflicts. See [Shortcomings](#shortcomings) for what
it doesn't do.

## Design decisions

- **A space is the unit of sync and access.** A shopping list, a team, a
  household. Each space has its own revision counter, and access is all or
  nothing per space (`authorize` with read or write). Everyone with access
  sees every row.
- **Three entry points.** The server is a router for express-extras (Postgres,
  Express 4). The client has no framework dependency. The React hooks are thin
  wrappers around `useSyncExternalStore`. Row types are inferred from the
  server's field validators (`InferEntities`), so the client has no schema of
  its own.
- **Operations are insert, update and delete, and an update carries only the
  fields that changed.** Concurrent edits to different fields both survive.
  Old clients can't overwrite fields they don't know. A delete wins over
  edits made without it, and IDs are chosen by clients and never reused.
- **The change log keeps only the latest revision of each row, and pulls
  serve the rows as they are now.** New columns and backfills reach clients,
  and a new device downloads each row once instead of replaying history. A
  pull from scratch skips deleted rows.
- **Pushes are confirmed by revision.** Local edits stay on top of the
  server's rows until a pull includes that revision, so the UI never briefly
  shows an older state between a push and the pull that follows it.
- **Refused operations are rejected one at a time.** The rest of the push is
  applied, and the client drops the refused one (`onReject`).
- **Clients can start over without losing edits.** Bumping the epoch in SQL
  makes every client re-download; bumping `version` on the client does it per
  device; a cursor ahead of the server (a backup restore) does it
  automatically. Unsent edits are kept and sent again.
- **Only consecutive edits of one row are merged**, so the outbox keeps
  causal order (a child's insert never jumps ahead of its parent's).
- **Unknown fields are ignored and unknown entities are stored**, so old and
  new clients and servers can run side by side during a deploy.
- **Pushes are batched at 50 operations or 64 kB**, under Express's default
  100 kB body limit.
- **The engine's tables are `sync_engine_*`**, so they don't collide with an
  app's own `sync_*` tables. Their `space_id` can be any type, for example
  `uuid` with a foreign key to the app's own spaces table.
- **Relations are a single declarative `parent`.** Deleting a parent deletes
  its children (recursively, logged so clients get the deletes), and writes to
  a child of a deleted parent are dropped. The config is checked at startup.
- **A failed notification doesn't fail the write.** Clients still pick it up
  on their next sync.
- **Live updates use server-sent events, with fallbacks.** Clients also sync
  on focus, when coming online and every 30 seconds. A stream that is closed
  reconnects with a 5 to 15 s backoff, and one that has gone silent for 35 s
  is replaced. Connections are shared per space and counted.

Added while porting existing apps:

- `migrate` on the client brings in data stored some other way (an earlier
  local format) with its unsent edits and cursor. To support it, a pull from
  scratch now replaces whatever rows the device had.
- `eventStream(getSpaceId)` serves the stream on an app's own route, such as
  one an older release already uses.
- The hooks accept a missing space ID, for UI that renders before a space is
  chosen.

## What works (verified)

- **Package:** 51 tests at 100% coverage, against real Postgres over HTTP,
  with Node 24 and 26. Lint, format and build pass, and the tarball contains
  only `dist`, the README and `package.json`.
- **Ported apps:** both pass their own test suites, type-check, lint and
  build. In a browser, two users see each other's changes in about 0.5 s,
  edits made offline sync on reconnect, reloading keeps the data, and the app
  recovers on its own after an API crash.
- **Moving a deployed app over:** simulated against the app's real previous
  release, with
  - an old client with unsent offline edits,
  - the migration running while the old server serves,
  - the new client on the same origin importing those edits,
  - an old tab left open, syncing live through the old API,
  - old and new servers side by side on one database.

  The old change log stayed complete and in order throughout.

## Shortcomings

Of the engine:

- **Writes that bypass the engine are invisible to clients.** That includes
  SQL and admin tools such as `@devmoods/postgres-admin`. Clients don't see
  such a change until the row changes through the engine. Bumping the epoch
  only helps for rows that already have a log entry. Database triggers
  maintaining the log would fix this.
- **Storage is `localStorage`.** It holds a few MB, and every edit rewrites
  the whole space as JSON. There's no IndexedDB, so no large spaces and no
  React Native.
- **Each connected space opens its own EventSource**, which hits the
  browser's 6-connection limit over HTTP/1.1.
- **Server rules are per-field validators and database constraints only.**
  There are no hooks for per-row permissions, invariants, derived fields or
  side effects.
- **Relations are one cascading `parent` per entity.** There's no "set null"
  or "restrict" on delete, no many-to-many, and no references across spaces.
- **Last writer wins, per field.** There are no counters or reordering
  operations, and no "only if unchanged" preconditions.
- **`spaceColumn` is one setting for every entity**, and field names always
  map to snake_case columns.
- **Every inferred field is required**, so an insert must pass all of them,
  nullable ones as `null`.
- **`engine.pull()` called in-process returns Postgres types** (`Date`),
  while HTTP returns JSON strings. `bigint` columns come back as strings.
- **Nothing is ever pruned.** `sync_engine_operations` and the log entries
  of deleted rows grow forever; a `prune()` is missing.
- **Refused edits are dropped, and only logged to the console** unless the
  app tells the user through `onReject`.
- **An edit to a space that isn't open is pushed once.** If the device is
  offline at that moment, the edit waits until the space is opened again.
- **`apply()` inside the caller's transaction notifies clients before the
  transaction commits.**
- **Row IDs come from `crypto.randomUUID()`**, which needs HTTPS or
  localhost, so testing on a phone over plain `http://192.168…` fails.

Found while porting (not caused by the engine):

- **React Query holds mutations back while offline.** Mutations that only
  call the client (`insert`, `update`, `delete`) need
  `networkMode: 'always'`.
- **The express-extras migrator splits a `.sql` migration at the word
  "rollback" anywhere in it, comments included.** It's worth fixing in
  `@devmoods/postgres`.

## Moving a deployed app onto the engine

An app that already syncs in production with code of its own, and whose
deploys update servers one at a time, has to move additively, with both
releases sharing the database:

- **A migration** creates the engine's tables and copies the history in with
  the same revision numbers and applied operation IDs. It then installs
  triggers that bridge the two releases:
  - both take revision numbers from one counter,
  - every change is written to both logs,
  - an operation applied by either release is known to both.
- **The old API stays** for clients still running the old code, implemented
  with `apply` and `eventStream`.
- **`migrate`** imports each device's old local copy, unsent edits included.
- **During the deploy window only:**
  - Servers on different releases don't notify each other's clients, so
    those clients wait for focus or the 30 s poll.
  - A new client can get 404s from servers not yet updated.
  - Concurrent writes to one space through an old and a new server can
    deadlock. Postgres aborts one, and that client retries.
- **Later:** once nothing calls the old API, remove it and drop the triggers,
  the old tables and the old columns.

An app that isn't live yet can replace its old sync tables in one migration
instead. Devices pull everything again, and unsent edits in the old local
format are lost unless `migrate` imports them.
