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
  Express 5). The client has no framework dependency. The React hooks are thin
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
- **A push with a 403 does not stop the pull.** The user may still be allowed
  to read. The edits are kept, as the access can come back, and the sync is
  an error.
- **Clients can start over without losing edits.** Bumping the epoch in SQL
  makes every client re-download; bumping `version` on the client does it per
  device; a cursor ahead of the server (a backup restore) does it
  automatically. Unsent edits are kept and sent again. After a restore, bump
  the epoch past every value it had since the backup: the cursor only shows
  a restore until the space has as many revisions again.
- **Only consecutive edits of one row are merged**, so the outbox keeps
  causal order (a child's insert never jumps ahead of its parent's). An edit
  is not merged into an operation that was in a push: a push that timed out
  can still reach the server after the next one, and would undo the edit.
- **Unknown fields are ignored and unknown entities are stored**, so old and
  new clients and servers can run side by side during a deploy.
- **A push starts with a limit of 50 operations.** The client also budgets
  64 KiB for the JSON of the operations plus one byte per operation. The
  commas and brackets add up to one byte more than that allowance. The
  first operation always goes in, even if it alone exceeds the budget.
  Each UTF-16 code unit takes at most three UTF-8 bytes, so the client
  only measures the text when it might exceed the budget.
- **The engine's tables are `sync_engine_*`**, so they don't collide with an
  app's own `sync_*` tables. Their `space_id` can be any type, for example
  `uuid` with a foreign key to the app's own spaces table.
- **Relations are a single declarative `parent`.** Deleting a parent deletes
  its children (recursively, logged so clients get the deletes), and writes to
  a child of a deleted parent are dropped. The config is checked at startup.
  Cycles are allowed, so an entity can be its own parent (a tree): the
  cascade only takes rows that aren't deleted yet, so it ends also when the
  rows loop.
- **A failed notification doesn't fail the write.** Clients still pick it up
  on their next sync.
- **Live updates use server-sent events, with fallbacks.** Clients also sync
  on focus, when coming online and every 30 seconds. A stream that is closed
  reconnects with a 5 to 15 s backoff, and one that has gone silent for 35 s
  is replaced. Connections are shared per space and counted.
- **A sync that finds nothing new does not write to the store.** Most syncs
  are like that, and a write stores the whole space and renders its rows again
  in every tab that has it open. Some still write: when the space is at
  revision 0, when edits wait in the outbox, when the stored copy has no epoch
  or is not fully pulled, and when the tab does not show the stored copy. It
  can have missed a write in another tab.

- **A bad operation never blocks the ones behind it.** The server checks the
  shape of each operation by itself and rejects it, instead of answering 400
  for the whole push. An exception raised by a trigger (P0001) is a rejection
  too, like constraint errors. The client halves a push that gets a 400 or
  413, and drops a single operation that gets a 413.
- **Edits don't wait for their space to be opened.** Spaces with unsent
  edits are synced when the device comes online and when any space is
  connected, and retried every 30 s after a network or server error (not
  after a 4xx: the server said no).
- **The store is a key-value interface: one value per space.** `get`, `set`,
  `delete`, `keys`, and an optional `subscribe` for writes in other tabs.
  Any method may return a promise. With a store that answers at once
  (`localStorage`), the client stays synchronous, so rows are there on the
  first render. With one that doesn't (IndexedDB), reads show an empty space
  until it is read, and writes still take a Web Lock per space, so tabs
  don't overwrite each other.
- **A stored space has a random ID, its `copy`.** It is gone after `clear`, so
  a sync that was running, in any tab, sees that its copy is gone before it
  writes. A sync stores an empty space before its first request to have one.
- **Server rules are one hook.** `beforeWrite` runs in the transaction of
  the write, so it can read the row, refuse (`Rejection`) or add columns.
  `onChange` is for side effects after the save, and gets the context, and
  the operation and field names of each change. The engine does not store
  them. `readonly` serves columns clients can't write.
- **A pruned row is still deleted.** `prune({ deletedRows: true })` deletes
  old soft-deleted rows, but not their log entries. The server looks in the log
  when a row is not in the table, so an old insert doesn't bring the row back,
  and writes to its children are dropped, as before the prune.
- **`touch` is the way back in for writes that bypassed the engine.** It
  logs the rows at new revisions in one statement per entity, and a row that
  is gone becomes a delete.

Added while porting existing apps:

- `migrate` on the client brings in data stored some other way (an earlier
  local format) with its unsent edits and cursor. To support it, a pull from
  scratch now replaces whatever rows the device had.
- `eventStream(getSpaceId)` serves the stream on an app's own route, such as
  one an older release already uses.
- The hooks accept a missing space ID, for UI that renders before a space is
  chosen.

## What works (verified)

- **Model:** a [Quint](https://quint-lang.org) model of the protocol, in
  [specs/sync-engine](../../../specs/sync-engine), with devices and tabs, a
  network that loses, delays, repeats and reorders requests and events,
  crashes, `clear()`, epoch bumps and restores. TLC checks every state
  within small bounds, and random runs go further: the rows converge, edits
  don't flicker, the server applies a device's edits in order, deletes win,
  retries change nothing, spaces stay apart, `clear()` is final, and every
  edit arrives. It found the merge into a sent push (fixed) and the restore
  that keeps the epoch (see above).

- **Package:** 65 tests at 100% coverage, against real Postgres over HTTP,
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

- **Writes that bypass the engine are invisible to clients until someone
  calls `touch`.** That includes SQL and admin tools such as
  `@devmoods/postgres-admin`. Bumping the epoch only helps for rows that
  already have a log entry. Database triggers maintaining the log would make
  it automatic.
- **Every edit writes the whole space to the store.** With `localStorage`
  that is a few MB at most. IndexedDB holds more, but a space is still one
  record, so large spaces are slow to write. React Native needs a store of
  its own, and isn't tested.
- **Each connected space opens its own EventSource**, which hits the
  browser's 6-connection limit over HTTP/1.1.
- **`beforeWrite` is not called for cascaded deletes**, and there's no hook
  that changes what a client may read: everyone with access to a space sees
  every row.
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
- **Log entries of deleted rows are never pruned.** `prune()` only deletes
  old operation IDs and, with `deletedRows`, the rows themselves. Dropping old
  delete entries needs a way to tell clients with an older cursor to start over
  (a column on `sync_engine_spaces`).
- **There's no way to delete a whole space.** `prune()` only takes rows that
  are deleted one by one, or with their parent.
- **A push that fails with a 5xx every time blocks the outbox.** The client
  can't tell a server bug from an outage, so it keeps the edits and retries.
- **Two tabs on different client `version`s reset each other's copy** for as
  long as both are open, e.g. an old tab left open across a deploy that
  bumps it. Nothing is lost, but both pull everything on each sync.
- **The client is not told if the user may write.** It finds out from the 403
  after an edit. An app with viewers must hide its edit buttons by itself.
- **Refused edits are dropped, and only logged to the console** unless the
  app tells the user through `onReject`.
- **The server doesn't remember refusals.** A push that timed out can still
  arrive, and apply an operation the server refused in the meantime, if it
  would take it now (a child whose parent came since). The client dropped it
  already; the next pull brings the row.
- **A push on its way when `clear()` runs can still be applied.** `clear()`
  removes what the device has, not what it sent.
- **More than one tab needs Web Locks** (all current browsers have them).
  Without them, tabs don't take turns writing a space, and one can overwrite
  the edits of another.
- **A restore loses what the server had after the backup**, also edits that
  devices had pulled since. Unsent and unpulled edits are sent again.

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
