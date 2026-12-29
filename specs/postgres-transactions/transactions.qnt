// -*- mode: Bluespec; -*-
/**
 * A model of `postgres.transaction()` in `@devmoods/postgres`
 * (packages/@devmoods/postgres/src/postgres.ts): one top-level transaction,
 * nested transactions with savepoints, the query scopes, `onCommit()` hooks,
 * and what happens when a query or the connection fails.
 *
 * Each step is one thing that can happen next in the event loop: a query
 * finishes on the server, user code in a callback does something, a
 * callback returns or throws, or the code that ends a transaction goes on.
 * User code can do anything at any time, also when the code would not
 * await it, so this covers queries and nested transactions that are not
 * awaited ("strays").
 *
 * See README.md for what is checked, and how to run it.
 */
module transactions {
  // ---------------------------------------------------------------------
  // Bounds. Every run ends, so the model checker can check all of them.
  // The module `bounded` at the end of this file sets them.
  // ---------------------------------------------------------------------

  /** The top-level transaction and the nested ones, in all. */
  const MAX_FRAMES: int
  /** Queries, onCommit() calls and nested transactions that user code starts. */
  const MAX_ACTIONS: int
  /** Lost connections, client errors and failing internal statements. */
  const MAX_FAULTS: int

  // ---------------------------------------------------------------------
  // Types
  // ---------------------------------------------------------------------

  /**
   * A queued query. `kind` is one of BEGIN, USER, SAVEPOINT, RELEASE,
   * ROLLBACK_TO, COMMIT and ROLLBACK. `frame` is the transaction it belongs
   * to, `name` the savepoint (sp_<name>).
   */
  type Query = { kind: str, frame: int, name: int }

  /**
   * One call of `postgres.transaction()`. Frame 0 is the top-level one.
   *
   * `pc` is where the code of the call is:
   * - top-level: begin, running, waitCommit, committing, waitRollback,
   *   rollingBack, then after its last query endCommitted, endRolledBack or
   *   endDestroy (see `topFinishes`), done
   * - nested: creating, running, relWait, releasing, rbWait, rollingBackTo,
   *   rbRelease, rbReleasing, done
   */
  type Frame = {
    parent: int,
    pc: str,
    /** The scope the callback runs in. */
    scope: int,
    /** The scope of the queries that end the savepoint. */
    cleanup: int,
    name: int,
    /** The callback has started. */
    started: bool,
    /** "" while it runs, then "ok" when the call resolves, or "err". */
    outcome: str,
  }

  type ServerSavepoint = { name: int, owner: int }

  type State = {
    // `Transaction` in postgres.ts
    queue: List[Query],
    scopes: List[int],
    closed: Set[int],
    nextScope: int,
    savepoints: List[int],
    commitHooks: List[List[int]],
    isBroken: bool,
    abortError: bool,
    isFinishing: bool,
    isReleased: bool,
    isCommitted: bool,
    isRolledBack: bool,
    frames: int -> Frame,
    // The pg client, and checkout() / release()
    clientStatus: str,
    hadError: bool,
    released: bool,
    releasedAsReusable: bool,
    // The Postgres server
    srvStatus: str,
    srvSavepoints: List[ServerSavepoint],
    /** What each frame wrote, since BEGIN and since each savepoint. */
    srvData: List[Set[int]],
    srvCommitted: Set[int],
    connAlive: bool,
    // Only for the properties
    hookOwner: int -> int,
    hooksRun: List[int],
    writes: Set[int],
    isolationViolated: bool,
    commitWhileBroken: bool,
    actions: int,
    faults: int,
  }

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------

  pure def lastOf(l: List[int]): int = l[l.length() - 1]

  /** Like `Array.prototype.indexOf()`: the first index, or -1. */
  pure def indexOf(l: List[int], x: int): int =
    range(0, l.length()).foldl(-1, (acc, i) => if (acc == -1 and l[i] == x) i else acc)

  /** Postgres uses the newest savepoint with a name. */
  pure def lastIndexOfName(l: List[ServerSavepoint], x: int): int =
    range(0, l.length()).foldl(-1, (acc, i) => if (l[i].name == x) i else acc)

  pure def concatAll(ls: List[List[int]]): List[int] =
    ls.foldl([], (acc, l) => acc.concat(l))

  pure def unionAll(ls: List[Set[int]]): Set[int] =
    ls.foldl(Set(), (acc, x) => acc.union(x))

  pure def listContains(l: List[int], x: int): bool =
    l.indices().exists(i => l[i] == x)

  pure def toSet(l: List[int]): Set[int] =
    l.indices().map(i => l[i])

  pure def frame(s: State, f: int): Frame = s.frames.get(f)

  pure def setFrame(s: State, f: int, fr: Frame): State =
    { ...s, frames: s.frames.set(f, fr) }

  pure def setPc(s: State, f: int, pc: str): State =
    setFrame(s, f, { ...frame(s, f), pc: pc })

  pure def finishFrame(s: State, f: int, outcome: str): State =
    setFrame(s, f, { ...frame(s, f), pc: "done", outcome: outcome })

  pure def isDone(s: State): bool =
    s.frames.keys().forall(f => frame(s, f).outcome != "")

  /**
   * True when frame `f` and every nested transaction around it resolved.
   * The top-level transaction is not part of it.
   */
  pure def chainOk(s: State, f: int): bool =
    range(0, MAX_FRAMES).foldl({ cur: f, ok: true }, (acc, _) =>
      if (acc.cur <= 0) acc
      else { cur: frame(s, acc.cur).parent, ok: acc.ok and frame(s, acc.cur).outcome == "ok" }
    ).ok

  // ---------------------------------------------------------------------
  // Transaction: scopes and bookkeeping
  // ---------------------------------------------------------------------

  /** `assertCanQuery()`, for a query that starts in `scope`. */
  pure def canQuery(s: State, scope: int): bool = and {
    not(s.isReleased),
    not(s.isFinishing),
    not(s.closed.contains(scope)),
    lastOf(s.scopes) == scope,
  }

  /** `closeScope()`: close the scope and the ones after it. */
  pure def closeScope(s: State, scope: int): State = {
    val i = indexOf(s.scopes, scope)
    if (i > 0)
      {
        ...s,
        closed: s.closed.union(toSet(s.scopes.slice(i, s.scopes.length()))),
        scopes: s.scopes.slice(0, i),
      }
    else s
  }

  /** `replaceScope()`, when the callback of nested frame `f` is done. */
  pure def replaceScope(s: State, f: int): State = {
    val fr = frame(s, f)
    if (s.closed.contains(fr.scope))
      setFrame(s, f, { ...fr, cleanup: fr.scope })
    else {
      val s1 = closeScope(s, fr.scope)
      setFrame(
        { ...s1, scopes: s1.scopes.append(s1.nextScope), nextScope: s1.nextScope + 1 },
        f,
        { ...fr, cleanup: s1.nextScope },
      )
    }
  }

  pure def enqueue(s: State, kind: str, f: int, name: int): State =
    { ...s, queue: s.queue.append({ kind: kind, frame: f, name: name }) }

  /** The bookkeeping in `rollbackToSavepoint()`. */
  pure def rollbackBookkeeping(s: State, name: int): State = {
    val i = indexOf(s.savepoints, name)
    if (i == -1) s
    else {
      ...s,
      abortError: false,
      savepoints: s.savepoints.slice(0, i + 1),
      commitHooks: s.commitHooks.slice(0, i + 1).append([]),
    }
  }

  /** The bookkeeping in `releaseSavepoint()`. */
  pure def releaseBookkeeping(s: State, name: int): State = {
    val i = indexOf(s.savepoints, name)
    if (i == -1) s
    else {
      val merged = s.commitHooks[i].concat(concatAll(s.commitHooks.slice(i + 1, s.commitHooks.length())))
      {
        ...s,
        savepoints: s.savepoints.slice(0, i),
        commitHooks: s.commitHooks.slice(0, i).append(merged),
      }
    }
  }

  // ---------------------------------------------------------------------
  // checkout() / release(), and the end of the top-level transaction
  // ---------------------------------------------------------------------

  /**
   * The `finally` of the top-level transaction: `release()`, then the
   * commit hooks.
   */
  pure def finishTop(s: State, destroy: bool, outcome: str): State = {
    val inTransaction = s.clientStatus == "T" or s.clientStatus == "E"
    val s1 = {
      ...s,
      isReleased: true,
      released: true,
      releasedAsReusable: not(destroy or s.isBroken or s.hadError or inTransaction),
    }
    val s2 =
      if (s1.isCommitted)
        { ...s1, hooksRun: s1.hooksRun.concat(concatAll(s1.commitHooks)), commitHooks: [[]] }
      else s1
    finishFrame(s2, 0, outcome)
  }

  // ---------------------------------------------------------------------
  // The Postgres server
  // ---------------------------------------------------------------------

  /**
   * Run `q` on the server. The result is ok, error, error25P02 (ignored in
   * an aborted transaction) or rollback (COMMIT that rolled back).
   */
  pure def serverRun(s: State, q: Query): { s: State, result: str } = {
    val n = s.srvSavepoints.length()
    if (q.kind == "BEGIN")
      { s: { ...s, srvStatus: "T", srvData: [Set()], srvSavepoints: [] }, result: "ok" }
    else if (q.kind == "COMMIT")
      if (s.srvStatus == "T")
        {
          s: {
            ...s,
            srvStatus: "I",
            srvCommitted: s.srvCommitted.union(unionAll(s.srvData)),
            srvData: [],
            srvSavepoints: [],
            commitWhileBroken: s.commitWhileBroken or s.isBroken,
          },
          result: "ok",
        }
      else
        {
          s: { ...s, srvStatus: "I", srvData: [], srvSavepoints: [], commitWhileBroken: s.commitWhileBroken or s.isBroken },
          result: "rollback",
        }
    else if (q.kind == "ROLLBACK")
      { s: { ...s, srvStatus: "I", srvData: [], srvSavepoints: [] }, result: "ok" }
    else if (s.srvStatus == "E" and q.kind != "ROLLBACK_TO")
      { s: s, result: "error25P02" }
    else if (q.kind == "USER") {
      val owner = if (n == 0) 0 else s.srvSavepoints[n - 1].owner
      val last = s.srvData.length() - 1
      {
        s: {
          ...s,
          srvData: s.srvData.replaceAt(last, s.srvData[last].union(Set(q.frame))),
          writes: s.writes.union(Set(q.frame)),
          isolationViolated: s.isolationViolated or owner != q.frame,
        },
        result: "ok",
      }
    }
    else if (q.kind == "SAVEPOINT")
      {
        s: {
          ...s,
          srvSavepoints: s.srvSavepoints.append({ name: q.name, owner: q.frame }),
          srvData: s.srvData.append(Set()),
        },
        result: "ok",
      }
    else {
      // RELEASE or ROLLBACK_TO
      val i = lastIndexOfName(s.srvSavepoints, q.name)
      if (i == -1)
        { s: { ...s, srvStatus: "E" }, result: "error" }
      else if (q.kind == "RELEASE") {
        val merged = unionAll(s.srvData.slice(i, s.srvData.length()))
        {
          s: {
            ...s,
            srvSavepoints: s.srvSavepoints.slice(0, i),
            srvData: s.srvData.slice(0, i).append(merged),
          },
          result: "ok",
        }
      }
      else
        {
          s: {
            ...s,
            srvStatus: "T",
            srvSavepoints: s.srvSavepoints.slice(0, i + 1),
            srvData: s.srvData.slice(0, i + 1).append(Set()),
          },
          result: "ok",
        }
    }
  }

  /** A server error on a statement that would work otherwise. */
  pure def serverFail(s: State, q: Query): State =
    if (q.kind == "BEGIN" or q.kind == "ROLLBACK") s
    else if (q.kind == "COMMIT")
      // Postgres ends the transaction when COMMIT fails.
      { ...s, srvStatus: "I", srvData: [], srvSavepoints: [] }
    else { ...s, srvStatus: "E" }

  // ---------------------------------------------------------------------
  // What the code does when a query of its own is done
  // ---------------------------------------------------------------------

  /**
   * `result` is one of ok, error, error25P02, rollback, transport (the
   * connection failed: not a PostgresError) and notSent (the
   * TransactionAbortedError from `runQuery()` on a broken connection).
   */
  pure def afterQuery(s: State, q: Query, result: str): State = {
    val f = q.frame
    val fr = frame(s, f)
    val ok = result == "ok"
    if (q.kind == "USER") s
    // The top-level transaction ends in a step of its own: topFinishes
    else if (q.kind == "BEGIN")
      if (ok) setFrame(s, 0, { ...fr, pc: "running", started: true })
      else setPc(s, 0, "endDestroy")
    else if (q.kind == "COMMIT")
      if (ok) setPc(s, 0, "endCommitted")
      else if (result == "transport" or result == "notSent") setPc(s, 0, "endDestroy")
      else setPc(s, 0, "endRolledBack")
    else if (q.kind == "ROLLBACK")
      if (ok) setPc(s, 0, "endRolledBack")
      else setPc(s, 0, "endDestroy")
    else if (q.kind == "SAVEPOINT")
      if (ok)
        setFrame(
          { ...s, savepoints: s.savepoints.append(q.name), commitHooks: s.commitHooks.append([]) },
          f,
          { ...fr, pc: "running", started: true },
        )
      else finishFrame(closeScope(s, fr.scope), f, "err")
    else if (q.kind == "ROLLBACK_TO")
      if (ok) setPc(rollbackBookkeeping(s, q.name), f, "rbRelease")
      else finishFrame(closeScope(s, fr.cleanup), f, "err")
    else if (fr.pc == "releasing")
      // RELEASE, after the callback resolved
      if (ok) finishFrame(closeScope(releaseBookkeeping(s, q.name), fr.cleanup), f, "ok")
      else if (s.isBroken) finishFrame(closeScope(s, fr.cleanup), f, "err")
      else setPc(s, f, "rbWait")
    else
      // RELEASE, after ROLLBACK TO
      if (ok) finishFrame(closeScope(releaseBookkeeping(s, q.name), fr.cleanup), f, "err")
      else finishFrame(closeScope(s, fr.cleanup), f, "err")
  }

  // ---------------------------------------------------------------------
  // State and initial state
  // ---------------------------------------------------------------------

  var s: State

  action init = s' = initialState(0)

  /**
   * For `quint run`: half of the runs have no faults. Faults otherwise come
   * early in most runs, as few other steps are possible then.
   */
  action simulationInit = {
    nondet faults = Set(0, MAX_FAULTS).oneOf()
    s' = initialState(faults)
  }

  /** `faults` faults are already used up. */
  pure def initialState(faults: int): State = {
    // checkout(), new Transaction() and query('BEGIN')
    queue: [{ kind: "BEGIN", frame: 0, name: 0 }],
    scopes: [0],
    closed: Set(),
    nextScope: 1,
    savepoints: [],
    commitHooks: [[]],
    isBroken: false,
    abortError: false,
    isFinishing: false,
    isReleased: false,
    isCommitted: false,
    isRolledBack: false,
    frames: Map(0 -> { parent: -1, pc: "begin", scope: 0, cleanup: 0, name: 0, started: false, outcome: "" }),
    clientStatus: "I",
    hadError: false,
    released: false,
    releasedAsReusable: false,
    srvStatus: "I",
    srvSavepoints: [],
    srvData: [],
    srvCommitted: Set(),
    connAlive: true,
    hookOwner: Map(),
    hooksRun: [],
    writes: Set(),
    isolationViolated: false,
    commitWhileBroken: false,
    actions: 0,
    faults: faults,
  }

  // ---------------------------------------------------------------------
  // Steps
  // ---------------------------------------------------------------------

  /**
   * The query at the head of the queue is done. `outcome` is normal (what
   * the server does), serverError (it fails on the server), transport (the
   * connection fails, and the server did not run it) or transportApplied
   * (the connection fails after the server ran it).
   */
  action runQuery = {
    nondet outcome = Set("normal", "serverError", "transport", "transportApplied").oneOf()
    runQueryWith(outcome)
  }

  action runQueryWith(outcome: str): bool = all {
    s.queue.length() > 0,
    val q = s.queue[0]
    val s0 = { ...s, queue: s.queue.slice(1, s.queue.length()) }
    val isFault = outcome != "normal" and not(q.kind == "USER" and outcome == "serverError")
    all {
      // A broken connection or a dead socket decides the result
      (s.isBroken or not(s.connAlive)) implies outcome == "normal",
      isFault implies s.faults < MAX_FAULTS,
      // A user query can only fail on its own in a transaction that is not aborted
      (q.kind == "USER" and outcome == "serverError") implies s.srvStatus == "T",
      val s1 = { ...s0, faults: if (isFault) s0.faults + 1 else s0.faults }
      if (s.isBroken)
        s' = afterQuery(s1, q, "notSent")
      else if (not(s.connAlive) or outcome == "transport")
        s' = afterQuery({ ...s1, isBroken: true }, q, "transport")
      else if (outcome == "transportApplied")
        s' = afterQuery({ ...serverRun(s1, q).s, isBroken: true }, q, "transport")
      else if (outcome == "serverError") {
        val s2 = serverFail(s1, q)
        s' = afterQuery(
          { ...s2, abortError: true, clientStatus: s2.srvStatus },
          q,
          "error",
        )
      }
      else {
        val r = serverRun(s1, q)
        val s2 = { ...r.s, clientStatus: r.s.srvStatus }
        val s3 = if (r.result == "error") { ...s2, abortError: true } else s2
        s' = afterQuery(s3, q, r.result)
      },
    },
  }

  /** User code in frame `f` starts a query. */
  action userQuery(f: int): bool = all {
    frame(s, f).started,
    s.actions < MAX_ACTIONS,
    canQuery(s, frame(s, f).scope),
    s' = { ...enqueue(s, "USER", f, 0), actions: s.actions + 1 },
  }

  /** User code in frame `f` calls `postgres.onCommit()`. */
  action userOnCommit(f: int): bool = all {
    frame(s, f).started,
    s.actions < MAX_ACTIONS,
    // assertCanQuery('onCommit')
    canQuery(s, frame(s, f).scope),
    val h = s.hookOwner.keys().size()
    val i = s.commitHooks.length() - 1
    s' = {
      ...s,
      commitHooks: s.commitHooks.replaceAt(i, s.commitHooks[i].append(h)),
      hookOwner: s.hookOwner.put(h, f),
      actions: s.actions + 1,
    },
  }

  /** User code in frame `f` starts a nested `postgres.transaction()`. */
  action userNested(f: int): bool = all {
    frame(s, f).started,
    s.actions < MAX_ACTIONS,
    s.frames.keys().size() < MAX_FRAMES,
    // openScope()
    canQuery(s, frame(s, f).scope),
    s.queue.length() == 0,
    val g = s.frames.keys().size()
    val scope = s.nextScope
    // createSavepoint() takes the name before the query
    val name = s.savepoints.length() + 1
    s' = {
      ...enqueue(s, "SAVEPOINT", g, name),
      scopes: s.scopes.append(scope),
      nextScope: scope + 1,
      frames: s.frames.put(g, { parent: f, pc: "creating", scope: scope, cleanup: scope, name: name, started: false, outcome: "" }),
      actions: s.actions + 1,
    },
  }

  /** `hasNestedScope()`: a nested transaction started in `scope` still runs. */
  pure def hasNestedScope(s: State, scope: int): bool = {
    val i = indexOf(s.scopes, scope)
    i != -1 and i < s.scopes.length() - 1
  }

  /** The callback of frame `f` resolves. */
  action callbackReturns(f: int): bool =
    callbackReturnsWith(f, hasNestedScope(s, frame(s, f).scope))

  /**
   * The same, just after the last query of a nested transaction that the
   * callback did not await. The code closes the scope of that one some ticks
   * after the query, so `hasNestedScope()` is still true. The model has closed
   * it already.
   */
  action callbackReturnsInGap(f: int): bool = all {
    // Its scope is open, and no nested transaction in it runs
    lastOf(s.scopes) == frame(s, f).scope,
    s.frames.keys().exists(g => frame(s, g).parent == f and frame(s, g).outcome != ""),
    callbackReturnsWith(f, true),
  }

  /** `nestedRuns` is what `hasNestedScope()` says in the code. */
  action callbackReturnsWith(f: int, nestedRuns: bool): bool = all {
    frame(s, f).pc == "running",
    if (f == 0)
      if (s.isBroken) s' = finishTop({ ...s, isRolledBack: true }, true, "err")
      // A nested transaction still runs: ROLLBACK
      else if (nestedRuns) s' = setPc({ ...s, isFinishing: true }, 0, "waitRollback")
      // runFinalQuery('COMMIT') sets isFinishing, then waits for the queue
      else s' = setPc({ ...s, isFinishing: true }, 0, "waitCommit")
    else {
      val s1 = replaceScope(s, f)
      if (not(nestedRuns)) s' = setPc(s1, f, "relWait")
      // A nested transaction still runs: roll back, like when the callback throws
      else if (s1.isBroken) s' = finishFrame(closeScope(s1, frame(s1, f).cleanup), f, "err")
      else s' = setPc(s1, f, "rbWait")
    },
  }

  /** The callback of frame `f` rejects. */
  action callbackThrows(f: int): bool = all {
    frame(s, f).pc == "running",
    if (f == 0)
      if (s.isBroken) s' = finishTop({ ...s, isRolledBack: true }, true, "err")
      else s' = setPc({ ...s, isFinishing: true }, 0, "waitRollback")
    else {
      val s1 = replaceScope(s, f)
      if (s1.isBroken) s' = finishFrame(closeScope(s1, frame(s1, f).cleanup), f, "err")
      else s' = setPc(s1, f, "rbWait")
    },
  }

  /** The code of frame `f` goes on after `waitForIdle()`, or another await. */
  action frameContinues(f: int): bool = {
    val fr = frame(s, f)
    val idle = s.queue.length() == 0
    any {
      all { fr.pc == "waitCommit", idle, s' = setPc(enqueue(s, "COMMIT", 0, 0), 0, "committing") },
      all { fr.pc == "waitRollback", idle, s' = setPc(enqueue(s, "ROLLBACK", 0, 0), 0, "rollingBack") },
      all {
        fr.pc == "relWait",
        idle,
        if (s.isBroken) s' = finishFrame(closeScope(s, fr.cleanup), f, "err")
        else if (canQuery(s, fr.cleanup)) s' = setPc(enqueue(s, "RELEASE", f, fr.name), f, "releasing")
        // RELEASE is refused, so the code rolls back instead
        else s' = setPc(s, f, "rbWait"),
      },
      all {
        fr.pc == "rbWait",
        idle,
        if (canQuery(s, fr.cleanup)) s' = setPc(enqueue(s, "ROLLBACK_TO", f, fr.name), f, "rollingBackTo")
        else s' = finishFrame(closeScope(s, fr.cleanup), f, "err"),
      },
      all {
        fr.pc == "rbRelease",
        if (canQuery(s, fr.cleanup)) s' = setPc(enqueue(s, "RELEASE", f, fr.name), f, "rbReleasing")
        else s' = finishFrame(closeScope(s, fr.cleanup), f, "err"),
      },
    }
  }

  /**
   * The top-level transaction goes on after its last query: the `catch` and
   * `finally` of `postgres.transaction()`, up to the commit hooks. That is
   * some ticks after the result, so code of a nested transaction that it did
   * not await can run first.
   */
  action topFinishes: bool = {
    val pc = frame(s, 0).pc
    if (pc == "endCommitted") s' = finishTop({ ...s, isCommitted: true }, false, "ok")
    else if (pc == "endRolledBack") s' = finishTop({ ...s, isRolledBack: true }, false, "err")
    else all { pc == "endDestroy", s' = finishTop(s, true, "err") }
  }

  /** The client gets an 'error' event, like when the server goes away. */
  action clientError = all {
    not(s.released),
    not(s.hadError),
    s.faults < MAX_FAULTS,
    s' = { ...s, hadError: true, connAlive: false, faults: s.faults + 1 },
  }

  /** Everything is done. */
  action finished = all { isDone(s), s.queue.length() == 0, s' = s }

  /** User code calls the library. */
  action userCalls = {
    nondet f = s.frames.keys().oneOf()
    any { userQuery(f), userOnCommit(f), userNested(f) }
  }

  /** A callback ends, or the code of a transaction goes on. */
  action frameSteps = {
    nondet f = s.frames.keys().oneOf()
    any { callbackReturns(f), callbackReturnsInGap(f), callbackThrows(f), frameContinues(f), topFinishes }
  }

  action step = any { runQuery, clientError, finished, userCalls, frameSteps }

  /**
   * The same steps for `quint run`, with more user calls, and fewer faults.
   * With `step`, most random runs end before user code did much.
   */
  action simulationStep = any {
    runQuery,
    clientError,
    finished,
    frameSteps,
    userCalls,
    userCalls,
    runQueryWith("normal"),
    runQueryWith("normal"),
    runQueryWith("normal"),
    runQueryWith("normal"),
  }

  // ---------------------------------------------------------------------
  // Properties
  // ---------------------------------------------------------------------

  /**
   * Commit-hook soundness: a hook runs if and only if the top-level
   * transaction commits and every nested transaction around the place it
   * was added in resolves.
   */
  val commitHookSoundness = isDone(s) implies s.hookOwner.keys().forall(h =>
    listContains(s.hooksRun, h) iff (s.isCommitted and chainOk(s, s.hookOwner.get(h)))
  )

  /** Hooks never run on a rollback, and never twice. */
  val commitHooksOnce = and {
    s.hooksRun.length() > 0 implies s.isCommitted,
    s.hooksRun.indices().forall(i =>
      s.hooksRun.indices().forall(j => i == j or s.hooksRun[i] != s.hooksRun[j])
    ),
  }

  /**
   * Pool hygiene: a client only goes back to the pool to be used again when
   * it is not in a transaction, had no error event, and is not broken.
   */
  val poolHygiene = (s.released and s.releasedAsReusable) implies and {
    s.srvStatus == "I",
    s.clientStatus == "I",
    not(s.hadError),
    not(s.isBroken),
    s.connAlive,
  }

  /**
   * Scope isolation: a user query runs on the server inside the savepoint of
   * its own transaction, never inside a nested one, or in an outer one.
   */
  val scopeIsolation = not(s.isolationViolated)

  /** Broken-connection safety: COMMIT is never sent on a broken connection. */
  val noCommitWhenBroken = not(s.commitWhileBroken)

  /** `commitHooks.length === savepoints.length + 1`, always. */
  val savepointStackInSync = s.commitHooks.length() == s.savepoints.length() + 1

  /** The savepoints the code knows of are the ones on the server. */
  val savepointsMatchServer = (s.srvStatus != "I" and not(s.isBroken)) implies
    s.savepoints == s.srvSavepoints.foldl([], (acc, sp) => acc.append(sp.name))

  /** An aborted transaction is known as one. */
  val abortErrorTracksServer = (s.srvStatus == "E" and not(s.isBroken)) implies s.abortError

  /**
   * Atomicity: the data of a nested transaction is only saved when it, and
   * every nested transaction around it, resolved. After a commit, all of
   * that data is saved.
   */
  val dataAtomicity = isDone(s) implies and {
    s.srvCommitted.forall(f => chainOk(s, f)),
    s.isCommitted implies s.writes.filter(f => chainOk(s, f)).subseteq(s.srvCommitted),
  }

  val allInvariants = and {
    commitHookSoundness,
    commitHooksOnce,
    poolHygiene,
    scopeIsolation,
    noCommitWhenBroken,
    savepointStackInSync,
    savepointsMatchServer,
    abortErrorTracksServer,
    dataAtomicity,
  }
}

/**
 * The model with the bounds that check.sh checks. The trace check in
 * traces.qnt uses higher ones, as a test can do more.
 */
module bounded {
  import transactions(MAX_FRAMES = 4, MAX_ACTIONS = 5, MAX_FAULTS = 1).*
}
