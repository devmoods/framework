// -*- mode: Bluespec; -*-
/**
 * A model of the sync protocol of `@devmoods/sync-engine`: the server in
 * packages/@devmoods/sync-engine/src/server.ts (`apply`, `applyOperation`,
 * `checkParent`, `deleteChildren`, `write`, `pull`) and the client in
 * client.ts (`mutate`, `sync`, `push`, `pull`, `settle`, `clear`,
 * `createView`), with devices, their tabs, and the network between them.
 *
 * Each step is one thing that happens: an edit, a step of a sync run, the
 * server handling one request, a fault, or a step of `clear()`. These are
 * atomic, as the code makes them:
 *
 * - A push or a pull on the server. Writers to a space take turns on the
 *   `select ... for update` of `sync_engine_spaces`, and a pull reads one
 *   snapshot.
 * - A read, change and write of the stored space (`updateState`). It holds
 *   the Web Lock of the space, so tabs take turns. A read without the lock
 *   (`load`) sees one stored value.
 *
 * See README.md for what is checked, and how to run it.
 */
module sync {
  // ---------------------------------------------------------------------
  // Bounds
  // ---------------------------------------------------------------------

  type Bounds = {
    /** The tabs, and the device of each. Tabs of a device share its store and locks. */
    tabs: int -> int,
    /** Edits (`insert`, `update`, `delete`). */
    maxEdits: int,
    /**
     * The rows edits are of, and the values they write. With `ownValues`,
     * device `d` writes `d + 1`: fewer states, and a write that wins still
     * shows whose it is.
     */
    editRows: Set[str],
    values: Set[int],
    ownValues: bool,
    /** Edits the server refuses (`beforeWrite` throws a `Rejection`). */
    maxBad: int,
    /**
     * Lost, delayed and duplicated requests and responses, 413s, 403s, lost
     * SSE events, timeouts, and crashes.
     */
    maxFaults: int,
    /** `clear(spaceId)` calls. */
    maxClears: int,
    /** Epoch bumps, restores from a backup, and new client versions. */
    maxResets: int,
    /** `pageSize` of the server: changes per pull. */
    pageSize: int,
    /** Operations per push from the client. */
    batchSize: int,
    /**
     * SSE: a push announces its revision to the tabs. Without it, tabs only
     * sync when they poll, which is enough for TLC.
     */
    events: bool,
    /**
     * After a restore from a backup, the epoch is set to one it never had.
     * DESIGN.md asks for it. False only in a test that shows why.
     */
    restoreBumpsEpoch: bool,
    /**
     * The client before the fix: it merges an edit into the last operation
     * also when that was sent. False only in a test that shows why.
     */
    mergeSent: bool,
  }

  pure val NONE = -1

  /** The space the clients sync, and another space. */
  pure val SPACE = "S"
  pure val OTHER_SPACE = "T"

  /**
   * The rows. `p1` and `px` are rows of a parent entity, `c1` of a child
   * entity whose `parent` is `p1` or `px`. `px` is in the other space from
   * the start, so the clients can only reach it with an ID they guess.
   */
  pure val ROWS = Set("p1", "c1", "px")
  pure val PARENTS = Set("p1", "px")
  pure val CHILD = "c1"
  pure val FOREIGN = "px"
  /** The values of the one field of each row, `v`. */
  pure val VALUES = Set(1, 2)

  /** For random runs: 2 devices, one with 2 tabs. */
  pure val SIMULATION_BOUNDS: Bounds = {
    tabs: Map(0 -> 0, 1 -> 0, 2 -> 1),
    maxEdits: 5,
    editRows: ROWS,
    values: VALUES,
    ownValues: false,
    maxBad: 1,
    maxFaults: 3,
    maxClears: 1,
    maxResets: 2,
    pageSize: 1,
    batchSize: 2,
    events: true,
    restoreBumpsEpoch: true,
    mergeSent: false,
  }

  /** For random runs: 2 devices, and edits, without faults or resets. */
  pure val CALM_BOUNDS: Bounds =
    { ...SIMULATION_BOUNDS, tabs: Map(0 -> 0, 1 -> 1), maxEdits: 6, maxFaults: 0, maxClears: 0, maxResets: 0 }

  /**
   * For TLC, which checks every state, so they are smaller: 2 devices with
   * a tab each, and 2 edits of `p1` and `c1`.
   */
  pure val TLC_SYNC_BOUNDS: Bounds = {
    tabs: Map(0 -> 0, 1 -> 1),
    maxEdits: 2,
    editRows: Set("p1", "c1"),
    values: VALUES,
    ownValues: true,
    maxBad: 0,
    maxFaults: 0,
    maxClears: 0,
    maxResets: 0,
    pageSize: 1,
    batchSize: 2,
    events: false,
    restoreBumpsEpoch: true,
    mergeSent: false,
  }

  /** For TLC: 1 device, 2 edits of `p1` and `c1`, and 2 faults. */
  pure val TLC_FAULT_BOUNDS: Bounds = { ...TLC_SYNC_BOUNDS, tabs: Map(0 -> 0), maxFaults: 2, ownValues: false }

  /** For TLC: 1 device with 2 tabs, an edit of `p1`, and `clear()`. */
  pure val TLC_TABS_BOUNDS: Bounds =
    { ...TLC_SYNC_BOUNDS, tabs: Map(0 -> 0, 1 -> 0), maxEdits: 1, editRows: Set("p1"), maxClears: 1 }

  /**
   * For TLC: 2 devices, an edit of `p1`, and a reset: an epoch bump, a new
   * client version, or a restore from a backup (taking it is not a reset).
   */
  pure val TLC_RESET_BOUNDS: Bounds =
    { ...TLC_SYNC_BOUNDS, maxEdits: 1, editRows: Set("p1"), maxResets: 1 }

  /**
   * For the liveness check with TLC: 2 devices, an edit of any row, also of
   * the other space, and a fault.
   */
  pure val TLC_LIVENESS_BOUNDS: Bounds =
    { ...TLC_SYNC_BOUNDS, maxEdits: 1, editRows: ROWS, maxFaults: 1 }

  // ---------------------------------------------------------------------
  // Types
  // ---------------------------------------------------------------------

  /**
   * An operation in the outbox (`Pending`), or in a push.
   *
   * - `op`: insert, update or delete. `v` is the data of an insert or an
   *   update, and `parent` that of an insert of the child row.
   * - `bad`: the server refuses it.
   * - `revision`: set once the server applied it, at or before this
   *   revision. NONE until then.
   * - `sent`: it was in a push, so an edit is not merged into it.
   * - `copy`, `parentSeen`: only for the properties. The copy of the space
   *   it was made in, and whether the parent of an inserted child was in
   *   the view then.
   */
  type Op = {
    id: int,
    row: str,
    op: str,
    v: int,
    parent: str,
    bad: bool,
    revision: int,
    sent: bool,
    copy: int,
    parentSeen: bool,
  }

  type LocalRow = { v: int, parent: str }

  /**
   * The stored space, `LocalState`. `epoch` is NONE before the first pull.
   * `rowsBy` is only for the properties: the copy of the run that last
   * wrote `rows`, or NONE.
   */
  type Local = {
    copy: int,
    epoch: int,
    cursor: int,
    rows: str -> LocalRow,
    outbox: List[Op],
    rowsBy: int,
  }

  type ServerRow = { space: str, deleted: bool, v: int, parent: str }

  /**
   * The database: the entity tables of both spaces, and for the space the
   * clients sync, `sync_engine_changes` (`log`), `sync_engine_spaces`
   * (`revision`, `epoch`) and `sync_engine_operations` (`applied`).
   *
   * The rest is only for the properties, and a restore brings it back with
   * the rest:
   * - `seenAt`: op id -> the revision after the push that handled it, for
   *   operations it did not refuse
   * - `effects`: op id -> how many times it changed a row
   * - `lastApplied`: copy -> the highest op id of the copy it handled
   * - `refused`: op ids it refused, once or more
   * - `deletedRows`: rows of the space that were deleted
   */
  type Server = {
    rows: str -> ServerRow,
    log: str -> { revision: int, deleted: bool },
    revision: int,
    epoch: int,
    applied: Set[int],
    seenAt: int -> int,
    effects: int -> int,
    lastApplied: int -> int,
    refused: Set[int],
    deletedRows: Set[str],
  }

  /** A change in a pull: an upsert with the row, or a delete. */
  type Change = { row: str, upsert: bool, v: int, parent: str }

  /**
   * The answer to a push or a pull. Status 200, 413 (the body is too large)
   * or 403 (the user may not write). Nothing was applied with a 413 or a
   * 403. A push has `revision` and `rejected`, a pull the rest.
   */
  type Response = {
    status: int,
    revision: int,
    rejected: Set[int],
    changes: Set[Change],
    cursor: int,
    epoch: int,
    hasMore: bool,
    reset: bool,
  }

  /**
   * A request on its way to the server. `tab` is the tab whose run waits
   * for the answer, or NONE when nobody does any more: the run timed out
   * or stopped, or it is a copy of a request the server got already.
   */
  type Request = { tab: int, kind: str, ops: List[Op], since: int, epoch: int }

  /**
   * A tab: its sync run (`Run`), and `clear()`.
   *
   * - `pc`: idle (no run), start (reads the copy), lock (waits for the
   *   sync-run lock of the device), push, pushWait, pull, pullWait, or
   *   finish (the rounds are done, and the run is still in `running`)
   * - `copy`: `run.copy`, NONE until known
   * - `again`, `want`: `run.again` and `run.wantRevision`
   * - `limit`: the batch size of `push()`, halved after a 413
   * - `batch`: the ids of the operations in the push
   * - `forbidden`: the push of this round got a 403, so the run fails after
   *   the pull (`refused` in `sync()`)
   * - `since`: the cursor the pull was asked with
   * - `pulled`: `pulledCursor`
   * - `response`: the answer, when `answered`
   * - `clear`: none, started (it stopped the run, and removed the space
   *   without the lock), stopped (stopped a run again), and then removes
   *   the space with the lock. `clearCopies` are the copies it saw.
   */
  type Tab = {
    pc: str,
    copy: int,
    again: bool,
    want: int,
    limit: int,
    batch: List[int],
    forbidden: bool,
    since: int,
    pulled: int,
    answered: bool,
    response: Response,
    clear: str,
    clearCopies: Set[int],
  }

  type State = {
    bounds: Bounds,
    server: Server,
    /** A backup of the database, when `backedUp`. */
    backup: Server,
    backedUp: bool,
    restored: bool,
    /** Operations the server had handled, and the restore took away. */
    lost: Set[int],
    /** The highest epoch the space ever had. */
    epochMax: int,
    /** device -> the stored space. No key: nothing stored. */
    store: int -> Local,
    tabs: int -> Tab,
    /** device -> the tab that holds the sync-run lock, or NONE. */
    lock: int -> int,
    requests: Set[Request],
    /** tab -> revisions announced over SSE, on their way to it. */
    events: int -> Set[int],
    /** The next id, for operations and copies. */
    next: int,
    edits: int,
    bad: int,
    faults: int,
    clears: int,
    resets: int,
    /**
     * Operations that got a 413 on their own. Every push with one of them is
     * too large, as the limit of the server is the same for all.
     */
    tooLarge: Set[int],
    // Only for the properties
    /** device -> copies a `clear()` that finished removed. */
    dead: int -> Set[int],
    /** An operation left an outbox before the pulled rows had it. */
    flicker: bool,
    /** The server handled an operation after a later one of the same copy. */
    misordered: bool,
    /** The server refused a child, as its parent was missing, that the client saw. */
    orphaned: bool,
    /** Rows whose insert was refused, or dropped by the client. */
    droppedInserts: Set[str],
  }

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------

  pure def max(a: int, b: int): int = if (a > b) a else b

  pure def without(m: a -> b, k: a): a -> b = m.keys().exclude(Set(k)).mapBy(x => m.get(x))

  pure def mapOps(l: List[Op], f: Op => Op): List[Op] = l.foldl([], (acc, o) => acc.append(f(o)))

  pure def anyOp(l: List[Op], p: Op => bool): bool = l.foldl(false, (acc, o) => acc or p(o))

  pure def hasId(l: List[int], id: int): bool = l.foldl(false, (acc, x) => acc or x == id)

  pure def isChild(row: str): bool = row == CHILD

  pure val NO_RESPONSE: Response = {
    status: 0,
    revision: 0,
    rejected: Set(),
    changes: Set(),
    cursor: 0,
    epoch: 0,
    hasMore: false,
    reset: false,
  }

  pure val IDLE: Tab = {
    pc: "idle",
    copy: NONE,
    again: false,
    want: 0,
    limit: 0,
    batch: [],
    forbidden: false,
    since: 0,
    pulled: 0,
    answered: false,
    response: NO_RESPONSE,
    clear: "none",
    clearCopies: Set(),
  }

  /** `parse(undefined)`: an empty space. */
  pure def emptyLocal(copy: int): Local =
    { copy: copy, epoch: NONE, cursor: 0, rows: Map(), outbox: [], rowsBy: NONE }

  pure def deviceOf(st: State, t: int): int = st.bounds.tabs.get(t)

  pure def devices(st: State): Set[int] = st.bounds.tabs.keys().map(t => st.bounds.tabs.get(t))

  pure def tabsOf(st: State, d: int): Set[int] = st.bounds.tabs.keys().filter(t => st.bounds.tabs.get(t) == d)

  pure def stored(st: State, d: int): bool = st.store.keys().contains(d)

  // ---------------------------------------------------------------------
  // The client's view: `createView(state.rows)` with the outbox on top
  // ---------------------------------------------------------------------

  /** `apply` of `createView`. */
  pure def applyLocal(rows: str -> LocalRow, o: Op): str -> LocalRow =
    if (o.op == "delete") without(rows, o.row)
    else if (o.op == "insert") {
      val parent = if (isChild(o.row)) o.parent else if (rows.keys().contains(o.row)) rows.get(o.row).parent else ""
      rows.put(o.row, { v: o.v, parent: parent })
    } else if (rows.keys().contains(o.row)) rows.put(o.row, { ...rows.get(o.row), v: o.v })
    else rows

  pure def viewOf(local: Local): str -> LocalRow = local.outbox.foldl(local.rows, (rows, o) => applyLocal(rows, o))

  /** One entity, either parents or children. */
  pure def table(rows: str -> LocalRow, child: bool): str -> LocalRow =
    rows.keys().filter(r => isChild(r) == child).mapBy(r => rows.get(r))

  /**
   * The outbox with an edit added, as `add` in `mutate`. Consecutive edits
   * of one row become one operation, with the id of the new one, unless
   * the last one is confirmed, a delete, or (since the fix) sent.
   */
  pure def addToOutbox(outbox: List[Op], o: Op, mergeSent: bool): List[Op] = {
    val n = outbox.length()
    if (n == 0) [o]
    else {
      val last = outbox[n - 1]
      if (last.revision != NONE or last.row != o.row or last.op == "delete" or (last.sent and not(mergeSent)))
        outbox.append(o)
      else if (o.op == "delete") outbox.replaceAt(n - 1, o)
      else
        outbox.replaceAt(n - 1, {
          ...o,
          op: if (last.op == "insert") "insert" else o.op,
          parent: if (o.op == "insert") o.parent else last.parent,
          parentSeen: if (o.op == "insert") o.parentSeen else last.parentSeen,
          bad: last.bad or o.bad,
        })
    }
  }

  /**
   * `settle`: drops the edits the pulled rows include. Also says if one of
   * them is not in the rows: the server did not handle it at or before
   * the cursor (for the property `noFlicker`). Not for the `lost` ones,
   * that a restore took from the server.
   */
  pure def settle(local: Local, server: Server, lost: Set[int]): { local: Local, flicker: bool } = {
    val gone = local.outbox.select(o => o.revision != NONE and o.revision <= local.cursor and not(lost.contains(o.id)))
    {
      local: { ...local, outbox: local.outbox.select(o => o.revision == NONE or o.revision > local.cursor) },
      flicker: anyOp(gone, o => not(server.seenAt.keys().contains(o.id)) or server.seenAt.get(o.id) > local.cursor),
    }
  }

  // ---------------------------------------------------------------------
  // The server
  // ---------------------------------------------------------------------

  /** The row is in the space, deleted or not (`findRow`). */
  pure def inSpace(sv: Server, row: str): bool =
    sv.rows.keys().contains(row) and sv.rows.get(row).space == SPACE

  pure def live(sv: Server, row: str): bool = inSpace(sv, row) and not(sv.rows.get(row).deleted)

  /** The rows of the space that are not deleted. */
  pure def liveRows(sv: Server): str -> LocalRow =
    sv.rows.keys().filter(r => live(sv, r)).mapBy(r => { v: sv.rows.get(r).v, parent: sv.rows.get(r).parent })

  /** `record`: logs the row at the next revision. */
  pure def record(sv: Server, row: str, deleted: bool): Server = {
    val revision = sv.revision + 1
    { ...sv, revision: revision, log: sv.log.put(row, { revision: revision, deleted: deleted }) }
  }

  pure def deleteOne(sv: Server, row: str): Server =
    record({
      ...sv,
      rows: sv.rows.set(row, { ...sv.rows.get(row), deleted: true }),
      deletedRows: sv.deletedRows.union(Set(row)),
    }, row, true)

  /**
   * Deletes the row and, with `deleteChildren`, the child row of it that is
   * not deleted yet. The child row has no children.
   */
  pure def deleteRow(sv: Server, row: str): Server = {
    val after = deleteOne(sv, row)
    if (live(after, CHILD) and after.rows.get(CHILD).parent == row) deleteOne(after, CHILD) else after
  }

  pure def writeRow(sv: Server, o: Op): Server = {
    val parent = if (isChild(o.row)) o.parent else ""
    val rows =
      if (not(sv.rows.keys().contains(o.row))) sv.rows.put(o.row, { space: SPACE, deleted: false, v: o.v, parent: parent })
      else if (o.op == "insert") sv.rows.set(o.row, { ...sv.rows.get(o.row), v: o.v, parent: parent })
      else sv.rows.set(o.row, { ...sv.rows.get(o.row), v: o.v })
    record({ ...sv, rows: rows }, o.row, false)
  }

  /**
   * `applyOperation`, for an operation not applied before. The result is
   * ok (the row changed, or nothing happened), refused, or noParent (refused,
   * as the parent is not in the space).
   */
  pure def applyOperation(sv: Server, o: Op): { server: Server, result: str } =
    if (o.op == "delete") {
      // beforeWrite, then the update that deletes it
      if (o.bad) { server: sv, result: "refused" }
      else if (live(sv, o.row)) { server: deleteRow(sv, o.row), result: "ok" }
      // Deleted, gone, or in another space: the same to the client
      else { server: sv, result: "ok" }
    } else if (o.op == "insert" and isChild(o.row) and not(inSpace(sv, o.parent))) {
      // checkParent
      { server: sv, result: "noParent" }
    } else if (o.op == "insert" and isChild(o.row) and sv.rows.get(o.parent).deleted) {
      // Deletion wins over writes from clients that missed it
      { server: sv, result: "ok" }
    } else if (o.bad) {
      { server: sv, result: "refused" }
    } else if (o.op == "insert") {
      if (not(sv.rows.keys().contains(o.row))) { server: writeRow(sv, o), result: "ok" }
      // `on conflict (id) do update ... where space and deleted_at is null`
      else if (sv.rows.get(o.row).space != SPACE) { server: sv, result: "refused" }
      else if (sv.rows.get(o.row).deleted) { server: sv, result: "ok" }
      else { server: writeRow(sv, o), result: "ok" }
    } else if (live(sv, o.row)) {
      { server: writeRow(sv, o), result: "ok" }
    } else {
      { server: sv, result: "ok" }
    }

  type Applied = { server: Server, rejected: Set[int], misordered: bool, orphaned: bool, refusedInserts: Set[str] }

  /**
   * One operation of a push, in `apply`: skipped if its id was applied, and
   * rolled back to its savepoint if it is refused (its id is not saved).
   */
  pure def applyOne(acc: Applied, o: Op, restored: bool, dropped: Set[str]): Applied = {
    val sv = acc.server
    if (sv.applied.contains(o.id)) acc
    else {
      val r = applyOperation(sv, o)
      if (r.result != "ok") {
        val parentDropped = dropped.union(acc.refusedInserts).contains(o.parent)
        {
          ...acc,
          server: { ...sv, refused: sv.refused.union(Set(o.id)) },
          rejected: acc.rejected.union(Set(o.id)),
          orphaned: acc.orphaned or (r.result == "noParent" and o.parentSeen and not(restored) and not(parentDropped)),
          refusedInserts: if (o.op == "insert") acc.refusedInserts.union(Set(o.row)) else acc.refusedInserts,
        }
      } else {
        val after = r.server
        val last = if (sv.lastApplied.keys().contains(o.copy)) sv.lastApplied.get(o.copy) else NONE
        val times = if (sv.effects.keys().contains(o.id)) sv.effects.get(o.id) else 0
        {
          ...acc,
          server: {
            ...after,
            applied: after.applied.union(Set(o.id)),
            seenAt: after.seenAt.put(o.id, after.revision),
            effects: if (after.revision > sv.revision) after.effects.put(o.id, times + 1) else after.effects,
            lastApplied: after.lastApplied.put(o.copy, max(last, o.id)),
          },
          misordered: acc.misordered or (last > o.id and not(sv.refused.contains(o.id))),
        }
      }
    }
  }

  /** A push: `apply` in `write`, with the space locked. */
  pure def applyPush(sv: Server, ops: List[Op], restored: bool, dropped: Set[str]): Applied =
  {
    val start: Applied = { server: sv, rejected: Set(), misordered: false, orphaned: false, refusedInserts: Set() }
    ops.foldl(start, (acc, o) => applyOne(acc, o, restored, dropped))
  }

  /**
   * A pull: `pull(spaceId, since, epoch)`, in one snapshot. The page is the
   * `pageSize` log entries with the lowest revisions after `from`. A row is
   * in the log once, so the order in the page does not matter.
   * One query suffices when the positive cursor equals the revision,
   * reset is false and entries is empty. A failed match contributes no
   * data to the page.
   */
  pure def page(sv: Server, since: int, epoch: int, pageSize: int): Response = {
    // A cursor from the future means the database was restored from a backup
    val reset = since > sv.revision or (epoch != NONE and epoch != sv.epoch)
    val from = if (reset) 0 else since
    val entries = sv.log.keys().filter(r => sv.log.get(r).revision > from and (from > 0 or not(sv.log.get(r).deleted)))
    val inPage = entries.filter(r => entries.filter(x => sv.log.get(x).revision < sv.log.get(r).revision).size() < pageSize)
    val hasMore = entries.size() > pageSize
    val last = inPage.fold(from, (acc, r) => max(acc, sv.log.get(r).revision))
    val changes = inPage.filter(r => not(sv.log.get(r).deleted) and live(sv, r) or from > 0).map(r =>
      if (not(sv.log.get(r).deleted) and live(sv, r))
        { row: r, upsert: true, v: sv.rows.get(r).v, parent: sv.rows.get(r).parent }
      else { row: r, upsert: false, v: 0, parent: "" }
    )
    {
      ...NO_RESPONSE,
      status: 200,
      changes: changes,
      cursor: if (hasMore) last else max(last, sv.revision),
      epoch: sv.epoch,
      hasMore: hasMore,
      reset: reset,
    }
  }

  pure def applyChanges(rows: str -> LocalRow, changes: Set[Change]): str -> LocalRow =
    changes.fold(rows, (acc, c) => if (c.upsert) acc.put(c.row, { v: c.v, parent: c.parent }) else without(acc, c.row))

  // ---------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------

  var s: State

  pure val INITIAL_SERVER: Server = {
    rows: Map(FOREIGN -> { space: OTHER_SPACE, deleted: false, v: 0, parent: "" }),
    log: Map(),
    revision: 0,
    epoch: 0,
    applied: Set(),
    seenAt: Map(),
    effects: Map(),
    lastApplied: Map(),
    refused: Set(),
    deletedRows: Set(),
  }

  pure def initialState(bounds: Bounds): State = {
    val st0 = {
      bounds: bounds,
      server: INITIAL_SERVER,
      backup: INITIAL_SERVER,
      backedUp: false,
      restored: false,
      lost: Set(),
      epochMax: 0,
      store: Map(),
      tabs: bounds.tabs.keys().mapBy(_ => IDLE),
      lock: Map(),
      requests: Set(),
      events: bounds.tabs.keys().mapBy(_ => Set()),
      next: 0,
      edits: 0,
      bad: 0,
      faults: 0,
      clears: 0,
      resets: 0,
      dead: Map(),
      flicker: false,
      misordered: false,
      orphaned: false,
      droppedInserts: Set(),
      tooLarge: Set(),
    }
    { ...st0, lock: devices(st0).mapBy(_ => NONE), dead: devices(st0).mapBy(_ => Set()) }
  }

  action init = s' = initialState(SIMULATION_BOUNDS)

  /** For `quint run`: with faults, or without and more edits. */
  action simulationInit = {
    nondet bounds = Set(SIMULATION_BOUNDS, CALM_BOUNDS).oneOf()
    s' = initialState(bounds)
  }

  /** For TLC: see the bounds at the top. */
  action initSync = s' = initialState(TLC_SYNC_BOUNDS)

  action initFaults = s' = initialState(TLC_FAULT_BOUNDS)

  action initTabs = s' = initialState(TLC_TABS_BOUNDS)

  action initResets = s' = initialState(TLC_RESET_BOUNDS)

  action initLiveness = s' = initialState(TLC_LIVENESS_BOUNDS)

  // ---------------------------------------------------------------------
  // Runs: what `stopRun` and a failed run leave
  // ---------------------------------------------------------------------

  /**
   * The run of the tab ends: it failed, or `stopRun`. It lets go of the
   * sync-run lock at once. A request it sent goes on without it, and the
   * answer is dropped.
   */
  pure def endRun(st: State, t: int): State = {
    val d = deviceOf(st, t)
    {
      ...st,
      tabs: st.tabs.set(t, { ...IDLE, clear: st.tabs.get(t).clear, clearCopies: st.tabs.get(t).clearCopies }),
      lock: if (st.lock.get(d) == t) st.lock.set(d, NONE) else st.lock,
      requests: st.requests.map(q => if (q.tab == t) { ...q, tab: NONE } else q),
    }
  }

  /** `stopIfCleared`: the copy of the run is gone. */
  pure def cleared(st: State, t: int): bool = {
    val d = deviceOf(st, t)
    val copy = st.tabs.get(t).copy
    // `if`, not `or`: TLC tries both sides of an `or` in an action
    copy != NONE and (if (stored(st, d)) st.store.get(d).copy != copy else true)
  }

  /**
   * The run has not started its first round, which clears `again` and
   * `want`. Setting them before is the same as not setting them.
   */
  pure def beforeRounds(tab: Tab): bool = tab.pc == "start" or tab.pc == "lock"

  /** `sync()`: a new run, or `again` for the one that runs. */
  pure def sync(st: State, t: int): State = {
    val tab = st.tabs.get(t)
    if (tab.pc == "idle") { ...st, tabs: st.tabs.set(t, { ...tab, pc: "start" }) }
    else if (beforeRounds(tab)) st
    else { ...st, tabs: st.tabs.set(t, { ...tab, again: true }) }
  }

  // ---------------------------------------------------------------------
  // Edits
  // ---------------------------------------------------------------------

  /**
   * `mutate` with one edit, in `updateState`. A space that is not stored
   * gets a new copy. An update needs the row in the view. A child can be
   * inserted under either parent, also one the client does not have.
   */
  action edit(t: int, kind: str, row: str, v: int, parent: str, bad: bool): bool = {
    val d = deviceOf(s, t)
    val local = if (stored(s, d)) s.store.get(d) else emptyLocal(s.next)
    val view = viewOf(local)
    val id = s.next + 1
    val o = {
      id: id,
      row: row,
      op: kind,
      v: if (kind == "delete") 0 else v,
      parent: if (kind == "insert" and isChild(row)) parent else "",
      bad: bad,
      revision: NONE,
      sent: false,
      copy: local.copy,
      parentSeen: kind == "insert" and isChild(row) and view.keys().contains(parent),
    }
    all {
      s.edits < s.bounds.maxEdits,
      not(bad) or s.bad < s.bounds.maxBad,
      // `clear()` asked for the lock first
      s.tabs.get(t).clear == "none",
      kind != "update" or view.keys().contains(row),
      s' = {
        ...s,
        store: s.store.put(d, { ...local, outbox: addToOutbox(local.outbox, o, s.bounds.mergeSent) }),
        next: id + 1,
        edits: s.edits + 1,
        bad: if (bad) s.bad + 1 else s.bad,
      },
    }
  }

  action editStep(t: int): bool = {
    nondet kind = Set("insert", "update", "delete").oneOf()
    nondet row = s.bounds.editRows.oneOf()
    nondet value = s.bounds.values.oneOf()
    val v = if (s.bounds.ownValues) deviceOf(s, t) + 1 else value
    nondet parent = PARENTS.oneOf()
    nondet bad = Set(false, true).oneOf()
    edit(t, kind, row, v, parent, bad)
  }

  // ---------------------------------------------------------------------
  // Sync runs
  // ---------------------------------------------------------------------

  /**
   * Something calls `sync()`: the 30 s poll, focus, coming online, an SSE
   * stream that opened or failed, or a scheduled push.
   */
  action poll(t: int): bool = s' = sync(s, t)

  /**
   * The run reads its copy: `load()`, or `updateInRun()` that stores an
   * empty space with a new copy.
   */
  action runStarts(t: int): bool = {
    val d = deviceOf(s, t)
    val tab = s.tabs.get(t)
    all {
      tab.pc == "start",
      if (stored(s, d))
        s' = { ...s, tabs: s.tabs.set(t, { ...tab, pc: "lock", copy: s.store.get(d).copy }) }
      else
        s' = {
          ...s,
          store: s.store.put(d, emptyLocal(s.next)),
          tabs: s.tabs.set(t, { ...tab, pc: "lock", copy: s.next }),
          next: s.next + 1,
        },
    }
  }

  /** The run gets the sync-run lock of the device, and starts a round. */
  action runLocks(t: int): bool = {
    val d = deviceOf(s, t)
    val tab = s.tabs.get(t)
    all {
      tab.pc == "lock",
      s.lock.get(d) == NONE,
      s' = {
        ...s,
        lock: s.lock.set(d, t),
        tabs: s.tabs.set(t, { ...tab, pc: "push", again: false, want: 0, limit: s.bounds.batchSize }),
      },
    }
  }

  /** A run whose copy is gone stops: in `loadInRun`, `updateInRun`, or on a storage event. */
  action runSeesCleared(t: int): bool = all {
    s.tabs.get(t).pc != "idle",
    cleared(s, t),
    s' = endRun(s, t),
  }

  /**
   * `unsent()` in `push()`: the first `limit` operations not confirmed, in
   * one `updateInRun` that marks them sent. None: on to the pull.
   */
  action pushStarts(t: int): bool = {
    val d = deviceOf(s, t)
    val tab = s.tabs.get(t)
    val local = s.store.get(d)
    val unsent = local.outbox.select(o => o.revision == NONE)
    val n = if (unsent.length() < tab.limit) unsent.length() else tab.limit
    val batch = unsent.slice(0, n)
    val ids = batch.foldl([], (acc, o) => acc.append(o.id))
    all {
      tab.pc == "push",
      not(cleared(s, t)),
      if (n == 0)
        s' = { ...s, tabs: s.tabs.set(t, { ...tab, pc: "pull" }) }
      else
        s' = {
          ...s,
          store: s.store.set(d, { ...local, outbox: mapOps(local.outbox, o => if (hasId(ids, o.id)) { ...o, sent: true } else o) }),
          tabs: s.tabs.set(t, { ...tab, pc: "pushWait", batch: ids, answered: false }),
          requests: s.requests.union(Set({ tab: t, kind: "push", ops: mapOps(batch, o => { ...o, sent: true }), since: 0, epoch: NONE })),
        },
    }
  }

  /**
   * The answer to a push. A 413 for more than one operation halves the
   * batch. A 413 for one drops it. A 403 keeps the outbox as it is, and the
   * run goes on to the pull. Otherwise, in `updateInRun`: drop the rejected,
   * set `revision` on the sent, and settle if the server has not gone back.
   */
  action pushAnswered(t: int): bool = {
    val d = deviceOf(s, t)
    val tab = s.tabs.get(t)
    val r = tab.response
    val split = r.status == 413 and tab.batch.length() > 1
    val tooLarge = r.status == 413 and tab.batch.length() == 1
    val rejected = if (tooLarge) Set(tab.batch[0]) else r.rejected
    val revision = if (tooLarge) 0 else r.revision
    val local = s.store.get(d)
    val confirmed = {
      ...local,
      outbox: mapOps(
        local.outbox.select(o => not(rejected.contains(o.id))),
        o => if (hasId(tab.batch, o.id)) { ...o, revision: revision } else o,
      ),
    }
    val settled = if (revision >= local.cursor) settle(confirmed, s.server, s.lost) else { local: confirmed, flicker: false }
    val droppedRow = local.outbox.select(o => tooLarge and o.id == tab.batch[0] and o.op == "insert")
    all {
      tab.pc == "pushWait",
      tab.answered,
      not(cleared(s, t)),
      if (r.status == 403)
        s' = {
          ...s,
          tabs: s.tabs.set(t, {
            ...tab,
            pc: "pull",
            batch: [],
            forbidden: true,
            answered: false,
            response: NO_RESPONSE,
          }),
        }
      else if (split)
        s' = {
          ...s,
          tabs: s.tabs.set(t, {
            ...tab,
            pc: "push",
            limit: (tab.batch.length() + 1) / 2,
            batch: [],
            answered: false,
            response: NO_RESPONSE,
          }),
        }
      else
        s' = {
          ...s,
          store: s.store.set(d, settled.local),
          tabs: s.tabs.set(t, { ...tab, pc: "push", batch: [], answered: false, response: NO_RESPONSE }),
          flicker: s.flicker or settled.flicker,
          droppedInserts: s.droppedInserts.union(droppedRow.foldl(Set(), (acc, o) => acc.union(Set(o.row)))),
          tooLarge: if (tooLarge) s.tooLarge.union(Set(tab.batch[0])) else s.tooLarge,
        },
    }
  }

  /** `pull()` asks for the changes after the cursor of the stored space. */
  action pullStarts(t: int): bool = {
    val d = deviceOf(s, t)
    val tab = s.tabs.get(t)
    val local = s.store.get(d)
    all {
      tab.pc == "pull",
      not(cleared(s, t)),
      s' = {
        ...s,
        tabs: s.tabs.set(t, { ...tab, pc: "pullWait", since: local.cursor, answered: false }),
        requests: s.requests.union(Set({ tab: t, kind: "pull", ops: [], since: local.cursor, epoch: local.epoch })),
      },
    }
  }

  /**
   * A page, in `updateInRun`. A reset replaces the rows and sends the
   * outbox again. If the cursor moved meanwhile, it pulls again from
   * there. A pull from 0 replaces the rows. Then it settles. When the last
   * page is in, the round is done, and another one starts if a sync or a
   * newer revision was asked for meanwhile.
   */
  action pullAnswered(t: int): bool = {
    val d = deviceOf(s, t)
    val tab = s.tabs.get(t)
    val p = tab.response
    val local = s.store.get(d)
    val moved = not(p.reset) and local.cursor != tab.since
    val again = tab.again or (p.reset and local.outbox.length() > 0)
    val base =
      if (p.reset) {
        ...local,
        rows: Map(),
        outbox: mapOps(local.outbox, o => { ...o, revision: NONE }),
      }
      else if (tab.since == 0) { ...local, rows: Map() }
      else local
    val pulled = { ...base, rows: applyChanges(base.rows, p.changes), cursor: p.cursor, epoch: p.epoch, rowsBy: tab.copy }
    val settled = settle(pulled, s.server, s.lost)
    val roundDone = not(p.hasMore)
    val anotherRound = again or tab.want > p.cursor
    all {
      tab.pc == "pullWait",
      tab.answered,
      not(cleared(s, t)),
      if (moved)
        s' = { ...s, tabs: s.tabs.set(t, { ...tab, pc: "pull", since: 0, answered: false, response: NO_RESPONSE }) }
      else
        s' = {
          ...s,
          store: s.store.set(d, settled.local),
          tabs: s.tabs.set(t, {
            ...tab,
            answered: false,
            response: NO_RESPONSE,
            since: 0,
            pulled: p.cursor,
            again: if (roundDone and anotherRound) false else again,
            want: if (roundDone and anotherRound) 0 else tab.want,
            limit: s.bounds.batchSize,
            forbidden: if (roundDone and anotherRound) false else tab.forbidden,
            pc: if (not(roundDone)) "pull" else if (anotherRound) "push" else "finish",
          }),
          lock: if (roundDone and not(anotherRound)) s.lock.set(d, NONE) else s.lock,
          flicker: s.flicker or settled.flicker,
        },
    }
  }

  /**
   * The `finally` of the run. A sync or a newer revision asked for since
   * the rounds ended starts a new run, unless the push of the last round got
   * a 403: the run failed then.
   */
  action runFinishes(t: int): bool = {
    val tab = s.tabs.get(t)
    all {
      tab.pc == "finish",
      s' = {
        ...s,
        tabs: s.tabs.set(t, {
          ...IDLE,
          clear: tab.clear,
          clearCopies: tab.clearCopies,
          pc: if (not(tab.forbidden) and (tab.again or tab.want > tab.pulled)) "start" else "idle",
        }),
      },
    }
  }

  action runStep(t: int): bool = any {
    runStarts(t),
    runLocks(t),
    runSeesCleared(t),
    pushStarts(t),
    pushAnswered(t),
    pullStarts(t),
    pullAnswered(t),
    runFinishes(t),
  }

  // ---------------------------------------------------------------------
  // The server
  // ---------------------------------------------------------------------

  /** The answer reaches the run that waits for it. */
  pure def answer(st: State, q: Request, r: Response, delivered: bool): State =
    if (delivered and q.tab != NONE)
      { ...st, tabs: st.tabs.set(q.tab, { ...st.tabs.get(q.tab), answered: true, response: r }) }
    else st

  /**
   * The server handles a request. Faults: the answer is lost (the client
   * times out), the request comes again later (`dup`), a push is too large
   * (413), or the user may not write for now (403). A push with an operation
   * that got a 413 on its own always gets one, and that is no fault. A push
   * that changed rows announces the new revision to every tab over SSE, after
   * it commits.
   */
  action serve(q: Request, fault: str): bool = {
    val delivered = fault != "lost"
    val huge = anyOp(q.ops, o => s.tooLarge.contains(o.id))
    val rest = if (fault == "dup") s.requests.exclude(Set(q)).union(Set({ ...q, tab: NONE })) else s.requests.exclude(Set(q))
    val st = {
      ...s,
      requests: rest,
      faults: if (fault == "none" or huge) s.faults else s.faults + 1,
    }
    all {
      fault == "none" or s.faults < s.bounds.maxFaults or huge,
      fault != "tooLarge" or (q.kind == "push" and q.ops.length() > 0),
      fault != "forbidden" or q.kind == "push",
      not(huge) or fault == "tooLarge",
      if (q.kind == "pull")
        s' = answer(st, q, page(s.server, q.since, q.epoch, s.bounds.pageSize), delivered)
      else if (fault == "tooLarge")
        s' = answer(st, q, { ...NO_RESPONSE, status: 413 }, true)
      else if (fault == "forbidden")
        s' = answer(st, q, { ...NO_RESPONSE, status: 403 }, true)
      else {
        val a = applyPush(s.server, q.ops, s.restored, s.droppedInserts)
        val changed = a.server.revision != s.server.revision
        s' = answer({
          ...st,
          server: a.server,
          events: if (changed and s.bounds.events) st.events.keys().mapBy(t => st.events.get(t).union(Set(a.server.revision))) else st.events,
          misordered: s.misordered or a.misordered,
          orphaned: s.orphaned or a.orphaned,
          droppedInserts: s.droppedInserts.union(a.refusedInserts),
        }, q, { ...NO_RESPONSE, status: 200, revision: a.server.revision, rejected: a.rejected }, delivered)
      },
    }
  }

  action serveStep = all {
    s.requests.size() > 0,
    nondet q = s.requests.oneOf()
    nondet fault = Set("none", "lost", "dup", "tooLarge", "forbidden").oneOf()
    serve(q, fault),
  }

  // ---------------------------------------------------------------------
  // Server-sent events
  // ---------------------------------------------------------------------

  /**
   * An SSE `data` event reaches the tab. A run that is going on wants the
   * revision. Otherwise the tab syncs, unless it has the revision (the echo
   * of its own push). With `dup`, the event comes again later.
   */
  action eventArrives(t: int, revision: int, dup: bool): bool = {
    val d = deviceOf(s, t)
    val tab = s.tabs.get(t)
    val cursor = if (stored(s, d)) s.store.get(d).cursor else 0
    val st = {
      ...s,
      events: if (dup) s.events else s.events.set(t, s.events.get(t).exclude(Set(revision))),
      faults: if (dup) s.faults + 1 else s.faults,
    }
    all {
      s.events.get(t).contains(revision),
      not(dup) or s.faults < s.bounds.maxFaults,
      if (beforeRounds(tab)) s' = st
      else if (tab.pc != "idle") s' = { ...st, tabs: st.tabs.set(t, { ...tab, want: max(tab.want, revision) }) }
      else if (revision > cursor) s' = sync(st, t)
      else s' = st,
    }
  }

  /** An SSE event is lost, or the stream is down. */
  action eventLost(t: int, revision: int): bool = all {
    s.events.get(t).contains(revision),
    s.faults < s.bounds.maxFaults,
    s' = { ...s, events: s.events.set(t, s.events.get(t).exclude(Set(revision))), faults: s.faults + 1 },
  }

  action eventStep(t: int): bool = all {
    s.events.get(t).size() > 0,
    nondet revision = s.events.get(t).oneOf()
    nondet dup = Set(false, true).oneOf()
    any { eventArrives(t, revision, dup), eventLost(t, revision) },
  }

  // ---------------------------------------------------------------------
  // Faults on the client
  // ---------------------------------------------------------------------

  /**
   * A request times out after 15 s (or the network is down), and the run
   * fails. While the request is on its way, that is a fault, and the
   * request is lost or goes on (`lost`). Once the server lost the answer,
   * it is what happens next.
   */
  action timeout(t: int, lost: bool): bool = {
    val tab = s.tabs.get(t)
    val inFlight = s.requests.exists(q => q.tab == t)
    val st = endRun({ ...s, requests: if (lost) s.requests.filter(q => q.tab != t) else s.requests }, t)
    all {
      tab.pc == "pushWait" or tab.pc == "pullWait",
      not(tab.answered),
      not(inFlight) or s.faults < s.bounds.maxFaults,
      s' = { ...st, faults: if (inFlight) s.faults + 1 else s.faults },
    }
  }

  /**
   * The device crashes or reloads: every tab starts again, without runs,
   * SSE events or a `clear()` going on. The store is kept. Requests on
   * their way still arrive.
   */
  pure def restart(st: State, d: int): State = {
    val ts = tabsOf(st, d)
    {
      ...st,
      tabs: st.tabs.keys().mapBy(t => if (ts.contains(t)) IDLE else st.tabs.get(t)),
      lock: st.lock.set(d, NONE),
      requests: st.requests.map(q => if (ts.contains(q.tab)) { ...q, tab: NONE } else q),
      events: st.events.keys().mapBy(t => if (ts.contains(t)) Set() else st.events.get(t)),
    }
  }

  action crash(d: int): bool = all {
    s.faults < s.bounds.maxFaults,
    s' = { ...restart(s, d), faults: s.faults + 1 },
  }

  /**
   * The device starts a client with a new `version`: `parse` drops the
   * rows, the cursor and the epoch, and keeps the copy and the outbox, with
   * no revisions, to send again.
   */
  action newVersion(d: int): bool = {
    val st = restart(s, d)
    all {
      s.resets < s.bounds.maxResets,
      stored(s, d),
      val local = s.store.get(d)
      s' = {
        ...st,
        store: st.store.set(d, { ...emptyLocal(local.copy), outbox: mapOps(local.outbox, o => { ...o, revision: NONE }) }),
        resets: s.resets + 1,
      },
    }
  }

  // ---------------------------------------------------------------------
  // The database: epochs, backups and restores
  // ---------------------------------------------------------------------

  /** `update sync_engine_spaces set epoch = epoch + 1`. */
  action bumpEpoch = all {
    s.resets < s.bounds.maxResets,
    s' = {
      ...s,
      server: { ...s.server, epoch: s.epochMax + 1 },
      epochMax: s.epochMax + 1,
      resets: s.resets + 1,
    },
  }

  action takeBackup = all {
    not(s.backedUp),
    s.resets < s.bounds.maxResets,
    s' = { ...s, backup: s.server, backedUp: true },
  }

  /**
   * The database is restored from the backup. With `restoreBumpsEpoch`,
   * the epoch is then set to one the space never had.
   */
  action restore = all {
    s.backedUp,
    not(s.restored),
    s.resets < s.bounds.maxResets,
    val epoch = if (s.bounds.restoreBumpsEpoch) s.epochMax + 1 else s.backup.epoch
    s' = {
      ...s,
      server: { ...s.backup, epoch: epoch },
      epochMax: max(s.epochMax, epoch),
      restored: true,
      lost: s.lost.union(s.server.seenAt.keys().exclude(s.backup.seenAt.keys())),
      resets: s.resets + 1,
    },
  }

  // ---------------------------------------------------------------------
  // clear(spaceId)
  // ---------------------------------------------------------------------

  /**
   * `clear(spaceId)` starts: `stopSpaces` stops the run of this tab, and
   * the space is removed without the lock. A write that holds the lock
   * and read the space before can write it back (`removed` false).
   */
  action clearStarts(t: int, removed: bool): bool = {
    val d = deviceOf(s, t)
    val st = endRun(s, t)
    all {
      s.clears < s.bounds.maxClears,
      s.tabs.get(t).clear == "none",
      s' = {
        ...st,
        store: if (removed) without(s.store, d) else s.store,
        tabs: st.tabs.set(t, {
          ...st.tabs.get(t),
          clear: "started",
          clearCopies: if (stored(s, d)) Set(s.store.get(d).copy) else Set(),
        }),
        clears: s.clears + 1,
      },
    }
  }

  /** `stopSpaces` again, once the removal is done, for a run that started meanwhile. */
  action clearStopsAgain(t: int): bool = {
    val st = endRun(s, t)
    all {
      s.tabs.get(t).clear == "started",
      s' = { ...st, tabs: st.tabs.set(t, { ...st.tabs.get(t), clear: "stopped" }) },
    }
  }

  /** `removeLocked`: the space is removed with the lock, and `clear()` resolves. */
  action clearEnds(t: int): bool = {
    val d = deviceOf(s, t)
    val tab = s.tabs.get(t)
    val copies = tab.clearCopies.union(if (stored(s, d)) Set(s.store.get(d).copy) else Set())
    all {
      tab.clear == "stopped",
      s' = {
        ...s,
        store: without(s.store, d),
        tabs: s.tabs.set(t, { ...tab, clear: "none", clearCopies: Set() }),
        dead: s.dead.set(d, s.dead.get(d).union(copies)),
      },
    }
  }

  action clearStep(t: int): bool = any {
    clearStarts(t, true),
    clearStarts(t, false),
    clearStopsAgain(t),
    clearEnds(t),
  }

  // ---------------------------------------------------------------------
  // Steps
  // ---------------------------------------------------------------------

  action tabStep = {
    nondet t = s.bounds.tabs.keys().oneOf()
    nondet lost = Set(false, true).oneOf()
    any { editStep(t), poll(t), runStep(t), eventStep(t), timeout(t, lost), clearStep(t) }
  }

  action deviceStep = {
    nondet d = devices(s).oneOf()
    any { crash(d), newVersion(d) }
  }

  action step = any { tabStep, serveStep, deviceStep, bumpEpoch, takeBackup, restore }

  // ---------------------------------------------------------------------
  // Fairness, for the liveness property
  // ---------------------------------------------------------------------

  /** Without a fault, or the 413 that a push with a too large operation always gets. */
  action serveFairly(q: Request): bool =
    serve(q, if (anyOp(q.ops, o => s.tooLarge.contains(o.id))) "tooLarge" else "none")

  /** The server answers a request of the tab. */
  action serveFor(t: int): bool = all {
    s.requests.exists(q => q.tab == t),
    nondet q = s.requests.filter(q => q.tab == t).oneOf()
    serveFairly(q),
  }

  /** A request that nobody waits for arrives in the end. */
  action serveLateOne = all {
    s.requests.exists(q => q.tab == NONE),
    nondet q = s.requests.filter(q => q.tab == NONE).oneOf()
    serveFairly(q),
  }

  /** The timeout of a request whose answer was lost. */
  action timesOut(t: int): bool = all { not(s.requests.exists(q => q.tab == t)), timeout(t, false) }

  action clearGoesOn(t: int): bool = any { clearStopsAgain(t), clearEnds(t) }

  /** What tab `t` does when it can, if there is such a tab. */
  action tabProgress(t: int, kind: str): bool = all {
    s.bounds.tabs.keys().contains(t),
    if (kind == "run") runStep(t)
    else if (kind == "poll") poll(t)
    else if (kind == "serve") serveFor(t)
    else if (kind == "timeout") timesOut(t)
    else clearGoesOn(t),
  }

  /**
   * The network delivers in the end, without faults: requests reach the
   * server and their answers the runs, also late ones. Runs go on, tabs
   * poll every 30 s, a lost answer times out, and `clear()` goes on. Not
   * edits, faults, `clear()` or resets: they do not have to happen. For
   * tabs 0 and 1, as many as the TLC bounds have.
   */
  temporal fairness = and {
    Set(0, 1).forall(t => Set("run", "poll", "serve", "timeout", "clear").forall(kind => weakFair(tabProgress(t, kind), s))),
    weakFair(serveLateOne, s),
  }

  // ---------------------------------------------------------------------
  // Properties
  // ---------------------------------------------------------------------

  /** The stored space is at the server's revision, in the same epoch. */
  def upToDate(st: State, d: int): bool = {
    val local = st.store.get(d)
    local.cursor == st.server.revision and (local.epoch == NONE or local.epoch == st.server.epoch)
  }

  /**
   * A stored space at the server's revision and epoch has the server's
   * rows: the pulls, in pages, while others write, add up to the rows.
   */
  val rowsMatchServer = devices(s).forall(d =>
    (stored(s, d) and upToDate(s, d)) implies s.store.get(d).rows == liveRows(s.server)
  )

  /**
   * Convergence: a client that has pulled the server's last revision, and
   * has no edits left, sees what the server has: the view
   * (`createView(state.rows)` with the outbox) is the rows of the space.
   */
  val convergence = devices(s).forall(d =>
    (stored(s, d) and upToDate(s, d) and s.store.get(d).outbox.length() == 0)
      implies viewOf(s.store.get(d)) == liveRows(s.server)
  )

  /** Reading one entity applies just its own edits. It agrees with the full view in mutate. */
  val entityViews = s.store.keys().forall(d => {
    val local = s.store.get(d)
    val full = viewOf(local)
    Set(false, true).forall(child => {
      val edits = local.outbox.select(o => isChild(o.row) == child)
      edits.foldl(table(local.rows, child), (rows, o) => applyLocal(rows, o)) == table(full, child)
    })
  })

  /**
   * No flicker: an edit stays in the outbox until the pulled rows include
   * it, that is until the cursor is at or past the revision of the push
   * that the server handled it in, unless it is refused or reset, or a
   * restore took it from the server.
   */
  val noFlicker = not(s.flicker)

  /** The outbox is in the order the edits were made: a merge keeps the place. */
  val outboxInOrder = devices(s).forall(d =>
    stored(s, d) implies {
      val outbox = s.store.get(d).outbox
      outbox.indices().forall(i => i == 0 or outbox[i - 1].id < outbox[i].id)
    }
  )

  /**
   * Causal order: the server never refuses a child for a missing parent
   * that the client saw, unless the insert of the parent was refused or
   * dropped, or the database was restored.
   */
  val parentFirst = not(s.orphaned)

  /**
   * The server handles the edits of a copy of a space in the order they
   * were made, also with requests that are delayed, lost or come twice.
   * Not an edit it refused before: refusals are not remembered, so a late
   * copy of the push can apply it.
   */
  val ownEditsInOrder = not(s.misordered)

  /**
   * Deletion wins: a deleted row stays deleted, and a child is only alive
   * with its parent.
   */
  val deletionWins = and {
    s.server.deletedRows.forall(r => s.server.rows.get(r).deleted),
    live(s.server, CHILD) implies live(s.server, s.server.rows.get(CHILD).parent),
  }

  /** Idempotency: an operation changes rows at most once, however often it is sent. */
  val idempotent = s.server.effects.keys().forall(id => s.server.effects.get(id) <= 1)

  /**
   * Spaces are apart: the row of the other space is never changed, logged
   * or pulled, and a child of the space has its parent in the space.
   */
  val spacesApart = and {
    s.server.rows.get(FOREIGN) == INITIAL_SERVER.rows.get(FOREIGN),
    not(s.server.log.keys().contains(FOREIGN)),
    devices(s).forall(d => stored(s, d) implies not(s.store.get(d).rows.keys().contains(FOREIGN))),
    s.server.rows.keys().contains(CHILD) implies inSpace(s.server, s.server.rows.get(CHILD).parent),
  }

  /**
   * `clear()` isolation: once `clear()` resolved, no run, in any tab,
   * brings back the copy it removed: not its outbox, and not rows pulled
   * for it.
   */
  val clearIsolation = devices(s).forall(d =>
    stored(s, d) implies {
      val local = s.store.get(d)
      and {
        not(s.dead.get(d).contains(local.copy)),
        local.outbox.foldl(true, (acc, o) => acc and o.copy == local.copy),
        local.rowsBy == NONE or local.rowsBy == local.copy,
      }
    }
  )

  /** One run of a device pushes or pulls at a time: the one with the sync-run lock. */
  val oneRunPerDevice = s.bounds.tabs.keys().forall(t =>
    Set("push", "pushWait", "pull", "pullWait").contains(s.tabs.get(t).pc) implies s.lock.get(deviceOf(s, t)) == t
  )

  /** Every device has synced: no edits left, at the server's revision, with its rows. */
  val synced = devices(s).forall(d =>
    stored(s, d) and upToDate(s, d) and s.store.get(d).outbox.length() == 0 and viewOf(s.store.get(d)) == liveRows(s.server)
  )

  /**
   * Liveness: every edit that is not refused reaches the server and leaves
   * every outbox, and every device ends up with the server's rows, on every
   * path where the network delivers in the end (`fairness`). Also after a
   * 413 halves a push, after a 403 for a push, and when a run goes another round for `again` or
   * `wantRevision`.
   */
  temporal editsArrive = fairness implies eventually(always(synced))

  val allInvariants = and {
    rowsMatchServer,
    convergence,
    entityViews,
    noFlicker,
    outboxInOrder,
    parentFirst,
    ownEditsInOrder,
    deletionWins,
    idempotent,
    spacesApart,
    clearIsolation,
    oneRunPerDevice,
  }
}
