# A model of the sync protocol of `@devmoods/sync-engine`

A [Quint](https://quint-lang.org) model of how the server and the clients of
`@devmoods/sync-engine` sync a space: edits and the outbox, pushes and pulls
on a bad network, server-sent events, crashes and new client versions,
`clear()` in one tab while another syncs, epoch bumps and restores from a
backup. The Specs workflow checks it; run it by hand.

- `sync.qnt`: the model, and the properties
- `sync_test.qnt`: runs through known cases, step by step, also the two
  counterexamples the model found
- `check.sh`: runs the checks

It is part of #234.

## What is in the model

The server is `apply`, `applyOperation`, `checkParent`, `deleteChildren`,
`write` and `pull` in
`packages/@devmoods/sync-engine/src/server.ts`. The client is `mutate`,
`sync`, `push`, `pull`, `settle`, `clear` and `createView` in `client.ts`.

Each step is one thing that happens:

- an edit (`mutate` with an insert, update or delete), in a tab
- a step of a sync run of a tab (`Run`): it reads its copy, waits for the
  sync-run lock of the device, picks a batch and sends it, takes the answer
  to the push, asks for a page, takes the page, and ends (the `finally`)
- something calls `sync()`: the 30 s poll, focus, coming online, a stream
  that opened. A run that goes on gets `again`.
- the server handles one request
- an SSE `data` event reaches a tab: a run wants the revision
  (`wantRevision`), or the tab syncs, unless it has the revision
- a step of `clear(spaceId)`: it stops the run of its tab and removes the
  space without the lock, stops a run again, then removes the space with the
  lock
- a fault, or a reset of the database or the device

These steps are atomic, as the code makes them:

- A push on the server. Writers to a space take turns on the
  `select ... for update` of `sync_engine_spaces`. Each operation has its
  savepoint, so a refused one is rolled back, and its operation id is not
  saved. The ids, the change log and the revision are saved together at the
  end of the push.
- A pull on the server. The space and its log are read in one query. The rows
  are only used when the space still has that revision and epoch. Each write
  changes the revision when it commits, and a bump changes the epoch, so they
  are from the same state. Otherwise the server reads the page again, from
  one snapshot in a `repeatable read` transaction.
- A read, change and write of the stored space (`updateState`). It holds the
  Web Lock of the space, so tabs take turns. A read without the lock
  (`load`) sees one stored value. The only write without the lock is the
  first removal in `clear()`. A write that held the lock and read the space
  before that removal writes it back; the model has that as a removal that
  does nothing.

The data:

- One space that the clients sync, and another space with one row, `px`.
  The clients only reach `px` with an ID they guess.
- A parent entity (`p1`, `px`) and a child entity (`c1`) whose `parent` is
  one of them, with one field, `v`. Deleting a parent deletes its children,
  and an insert of a child under a deleted parent is dropped.
- Operation ids, copies of the space (`copy`), revisions and epochs.

Faults:

- A request is lost, or comes late, after the client gave up on it. The
  server handles a request twice. The answer is lost. Requests arrive in any
  order.
- A push gets a 413 (the body is too large), and nothing is applied. A push
  with an operation that got a 413 on its own always gets one: the limit of
  the server is the same for every request.
- A push gets a 403: the user may not write for now. Nothing is applied, the
  client keeps the edits, and it still pulls.
- A request times out while it is on its way. After a lost answer, the
  timeout is what happens next, not a fault.
- An SSE event is lost or comes twice. Events arrive in any order.
- A device crashes or reloads: its runs and events are gone, the store is
  kept, and requests on their way still arrive.
- A device starts a new client `version`: `parse` drops the rows and the
  cursor, and keeps the outbox to send again.
- The epoch is bumped. The database is restored from a backup taken
  earlier, and then the epoch is set to one it never had (see
  [What it found](#what-it-found)).
- The server refuses an edit (`beforeWrite` throws a `Rejection`), and IDs
  and parents in the other space.

What it leaves out:

- Pushes to more than one space, and more than one row of each entity in the
  space. One field per row, so "last writer wins, per field" is not checked
  for two fields at once.
- A child that moves to another parent: `parent` is only set by an insert.
- `beforeWrite` that adds columns, `onChange`, `touch`, `migrate`, readonly
  columns, and unknown entities.
- `prune`: operation ids and deleted rows are kept. For a deleted row that is
  in the change log as deleted, the only ones `prune` takes, `findRow` gives
  the same answer before and after, so a prune changes nothing in the model.
- Two tabs on different client versions.
- The `pulled` flag, the status, and the caches of the rows in the tabs. The
  view is computed from the stored space.
- `syncPending`, scheduled pushes and the retry after a failed sync: every
  tab is connected, and polls.
- The protocol model uses operation counts. A push can get a 413 at any
  size. Separately, `batchBytesTest` checks when the client can skip
  measuring UTF-8 bytes, with a budget of 8 bytes.
- How long things take, and the `failed` state.
- A user who never may write again, and a 403 for a pull.

The bounds are at the top of `sync.qnt`. All have pages of 1 row, so pulls
take more than one page, and batches of 2 operations:

| Init action      | Devices (tabs) | Edits | Rows   | Refused | Faults | `clear()` | Resets | SSE | Used by    |
| ---------------- | -------------- | ----- | ------ | ------- | ------ | --------- | ------ | --- | ---------- |
| `simulationInit` | 2 (2 + 1)      | 5     | all    | 1       | 3      | 1         | 2      | yes | `simulate` |
|                  | 2 (1 + 1)      | 6     | all    | 1       | 0      | 0         | 0      | yes | `simulate` |
| `initSync`       | 2 (1 + 1)      | 2     | p1, c1 | 0       | 0      | 0         | 0      | no  | `verify`   |
| `initFaults`     | 1 (1)          | 2     | p1, c1 | 0       | 2      | 0         | 0      | no  | `verify`   |
| `initTabs`       | 1 (2)          | 1     | p1     | 0       | 0      | 1         | 0      | no  | `verify`   |
| `initResets`     | 2 (1 + 1)      | 1     | p1     | 0       | 0      | 0         | 1      | no  | `verify`   |
| `initLiveness`   | 2 (1 + 1)      | 1     | all    | 0       | 1      | 0         | 0      | no  | `liveness` |

TLC checks every state, so its bounds are small, and without SSE: the tabs
poll. A backup is no reset, so `initResets` has a restore, an epoch bump, or
a new client version. Random runs go further.

TLC checks about 1.9 million states from `initSync` (4 minutes on 8
cores), 340 000 from `initFaults`, 300 000 from `initTabs`, 1 million from
`initResets`, and 460 000 for `liveness`. All of `check.sh` takes about 10
minutes, and 21 on a GitHub runner. `initResets` with 2 resets, like a
restore and a new client version, has 8 million states (13 minutes), and
nothing was found there either.

## Properties

`allInvariants` has all of them:

- `rowsMatchServer`: a stored space at the server's revision, in the same
  epoch, has the server's rows. The pages of a pull add up to the rows, also
  while others write and delete between pages.
- `convergence`: a client at the server's revision with no edits left sees
  what the server has. Its view (`createView(state.rows)` with the outbox) is
  the rows of the space.
- `entityViews`: applying just the edits of one entity gives the same rows
  for it as applying the whole outbox. This holds for parents and children.
- `noFlicker`: an edit stays in the outbox until the pulled rows include it,
  that is until the cursor is at or past the revision of the push the server
  handled it in. Unless the server refused it, it was reset, or a restore
  took it from the server.
- `outboxInOrder`: the outbox is in the order the edits were made. A merge
  keeps the place of the operation it replaces.
- `parentFirst`: causal order. The server never refuses a child for a missing
  parent that the client saw, unless the parent's insert was refused or
  dropped, or the database was restored.
- `ownEditsInOrder`: the server handles the edits of a copy of a space in
  the order they were made, also with requests that are lost, late or come
  twice. Not an edit it refused before: see
  [Assumptions](#assumptions).
- `deletionWins`: a deleted row stays deleted, and a child is only alive with
  its parent: an insert or update made without the delete, `on conflict ...
  where deleted_at is null` included, never brings it back.
- `idempotent`: an operation changes rows at most once, however often it is
  sent.
- `spacesApart`: the row of the other space is never changed, logged or
  pulled, and a child of the space has its parent in the space.
- `clearIsolation`: once `clear()` resolved, no run, in any tab, brings back
  the copy it removed: not its outbox, and not rows pulled for it.
- `oneRunPerDevice`: one run of a device pushes or pulls at a time: the one
  with the sync-run lock.

And a temporal property:

- `editsArrive`: liveness. Every edit that is not refused reaches the server
  and leaves every outbox, and every device ends up with the server's rows,
  on every path where the network delivers in the end (`fairness`): requests
  and late requests arrive, answers too, runs go on and tabs poll. Also
  after a 413 halves a push, after a 403 for a push, and when a run goes
  another round for `again` or `wantRevision`. Edits, faults and resets do not have to happen.

## What it found

Two counterexamples. `sync_test.qnt` has a run of each.

- **A push that timed out undid a newer edit.** The client merged an edit
  into the last operation of the outbox, with a new operation id, also when
  that operation was in a push that timed out. That push could still reach
  the server after the push of the merged operation, and the server did not
  know its id, so it applied the older edit last: the row went back. With a
  delete, a deleted row came back. Fixed in `client.ts`: the push marks the
  operations it sends (`sent`), in the same write that picks them, and an
  edit is not merged into one that was sent. Run
  `mergeIntoSentLosesEditTest` shows the old client (`mergeSent`),
  `noMergeIntoSentTest` the new one. TLC finds it from `initFaults` too,
  with `mergeSent`.
- **A restore that keeps the epoch.** A client finds out about a restore by
  its cursor being ahead of the server. Once the server has as many
  revisions again, it can not tell. It then keeps rows the server lost,
  misses rows the server got since, and drops edits the server confirmed
  before the restore. `DESIGN.md` now says to set the epoch to one the space
  never had after a restore. The model does so (`restoreBumpsEpoch`), and run
  `restoreWithoutEpochTest` shows what happens without it.

## Assumptions

What the model takes as given, also in `DESIGN.md`:

- After a restore from a backup, the epoch is set to one the space never had.
- The browser has Web Locks, when more than one tab is open. Without them,
  tabs do not take turns, and one can overwrite the edits of another.
- A request that timed out can still reach the server. The server does not
  remember the operations it refused, so a late push can apply an operation
  it refused before, if it would take it now: a child whose parent has come
  since. The client dropped it already, and called `onReject`. Then the next
  pull brings the row.
- A push on its way when `clear()` runs can still be applied, and the rows it
  writes are pulled again. `clear()` only removes what the device has.
- A restore loses what the server had after the backup, also edits it
  confirmed that devices have pulled since.

## Run it

```sh
specs/sync-engine/check.sh
```

It uses Quint from npm, with `npx`. The steps:

- `typecheck`
- `test`: the runs in `sync_test.qnt`
- `simulate`: random runs, `SAMPLES` of them (100000 by default)
- `verify`: every state that can be reached, with TLC, from `initSync`,
  `initFaults`, `initTabs` and `initResets`. It needs Java 17 or newer. Quint downloads
  Apalache, which has TLC, the first time.
- `liveness`: `editsArrive`, with TLC, from `initLiveness`

Run one or more of them with `check.sh test simulate`.

When you change `server.ts` or `client.ts` in a way that changes the
protocol, change the model the same way, and add a run to `sync_test.qnt`
for a new case. There is no trace check yet: nothing checks that the code
does what the model does.
