// -*- mode: Bluespec; -*-
/**
 * A model of how the app starts and stops its resources in
 * `@devmoods/express-extras`: `start()` and `onSignal()` of
 * `createExpressServer()` (packages/@devmoods/express-extras/src/listen.ts),
 * with `startResource()` and `stopResource()` (resources.ts).
 *
 * `start()` starts the resources in list order, then calls `onStart()`, then
 * listens. When a step fails, the resources that started are stopped again,
 * last first. A signal (`SIGTERM`, `SIGINT` or `terminate()`) shuts the app
 * down: the shutdown hooks of the app and of the resources, then
 * `process.exit()`.
 *
 * Each step is one thing that can happen next in the event loop: user code
 * calls `start()`, a signal comes, or a promise the code awaits settles, and
 * the code goes on to its next `await`.
 *
 * See README.md for what is checked, and how to run it.
 */
module resources {
  // ---------------------------------------------------------------------
  // Bounds
  // ---------------------------------------------------------------------

  type Bounds = {
    /** Resources in the list. */
    resources: int,
    /** `start()` calls, one after the other. */
    maxStarts: int,
    /**
     * Steps that fail: `start()`, `stop()` (or its deadline) and the
     * shutdown hooks of a resource, `onStart()`, listen, and the hooks of
     * the app.
     */
    maxFaults: int,
  }

  /** For random runs. */
  pure val SIMULATION: Bounds = { resources: 3, maxStarts: 3, maxFaults: 3 }

  /** For TLC, which checks every state. */
  pure val TLC: Bounds = { resources: 3, maxStarts: 2, maxFaults: 2 }

  pure val NONE = -1

  // ---------------------------------------------------------------------
  // Types
  // ---------------------------------------------------------------------

  /**
   * One resource, and the calls of its hooks.
   *
   * - `starting`: a `start()` that has not settled
   * - `startOk`: `start()` calls that resolved
   * - `stops`: `stop()` calls
   * - `stopRunning`: a `stop()` that has not settled, inside its deadline
   * - `stopFails`: `stop()` calls that rejected or timed out
   * - `destroys`, `befores`, `afters`: calls of `destroy()`,
   *   `beforeShutdown()` and `afterShutdown()`
   */
  type Res = {
    starting: bool,
    startOk: int,
    stops: int,
    stopRunning: bool,
    stopFails: int,
    destroys: int,
    befores: int,
    afters: int,
  }

  /**
   * A `startResources()` call. Status starting (it waits for the `start()`
   * of resource `current`), rollback (it waits for the `stopResources()`
   * call `loop`), rejected or resolved.
   */
  type Run = { status: str, current: int, loop: int }

  /**
   * A `stopResources()` call: the resource whose `stop()` it waits for.
   * `ok` is false when a `stop()` failed.
   */
  type Loop = { current: int, done: bool, ok: bool }

  /**
   * A `start()` call: where it waits.
   *
   * - `run`: for the `starting` promise, the `startResources()` call `runId`
   * - `onStart`, `listen`: for `onStart()`, or for `ctl.start()`
   * - `rollback`: in `catch`, for the `stopResources()` call `loop`
   * - `resolved`, `rejected`: it is done
   *
   * In `start()`, `first` and `added` are always true here: see
   * `startCall`. So the model has no fields for them.
   */
  type Call = { pc: str, runId: int, loop: int }

  /**
   * The shutdown of `onSignal()`. `phase` is the step it waits for: none
   * (no signal yet), delay, beforeApp, beforeRes (of `order[i]`), drain,
   * onShutdown, stops (the `stopResources()` call `loop`), afterApp,
   * afterRes (of `order[i]`), or exited.
   *
   * - `sawListening`: `server.listening` when the signal came
   * - `order`: `stopOrder`, the started resources when the signal came,
   *   last first
   * - `ok`: no hook failed
   */
  type Shutdown = {
    phase: str,
    sawListening: bool,
    order: List[int],
    i: int,
    loop: int,
    ok: bool,
  }

  type State = {
    bounds: Bounds,
    res: int -> Res,
    /** The `started` array. */
    started: List[int],
    /** The `starting` promise: a `startResources()` call, or NONE. */
    starting: int,
    runs: int -> Run,
    loops: int -> Loop,
    calls: List[Call],
    /** The signal handlers are added. */
    handlers: bool,
    stopping: bool,
    /** `server.listening`. */
    listening: bool,
    shutdown: Shutdown,
    exitCode: int,
    faults: int,
    /** A resource started while one before it in the list was not up. */
    startedOutOfOrder: bool,
    /** `onStart()` was called while a resource was not up. */
    onStartWithoutAll: bool,
    /** The server started to listen while a resource was not up. */
    listenedWithoutAll: bool,
    /** An `afterShutdown()` was called while a `stop()` ran. */
    afterDuringStop: bool,
  }

  pure val newRes: Res = {
    starting: false,
    startOk: 0,
    stops: 0,
    stopRunning: false,
    stopFails: 0,
    destroys: 0,
    befores: 0,
    afters: 0,
  }

  pure val noShutdown: Shutdown =
    { phase: "none", sawListening: false, order: [], i: 0, loop: NONE, ok: true }

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------

  /** Started, and `stop()` not called since. */
  pure def isUp(r: Res): bool = r.startOk > r.stops

  pure def allUp(s: State): bool = s.res.keys().forall(i => isUp(s.res.get(i)))

  pure def setRes(s: State, i: int, r: Res): State = { ...s, res: s.res.set(i, r) }

  pure def setRun(s: State, id: int, rn: Run): State = { ...s, runs: s.runs.set(id, rn) }

  pure def setLoop(s: State, id: int, l: Loop): State = { ...s, loops: s.loops.set(id, l) }

  pure def setCall(s: State, k: int, c: Call): State =
    { ...s, calls: s.calls.replaceAt(k, c) }

  pure def setShutdown(s: State, sd: Shutdown): State = { ...s, shutdown: sd }

  pure def reversed(l: List[int]): List[int] = l.foldl([], (acc, x) => [x].concat(acc))

  pure def fault(s: State, ok: bool): State = if (ok) s else { ...s, faults: s.faults + 1 }

  pure def anyStopRunning(s: State): bool =
    s.res.keys().exists(i => s.res.get(i).stopRunning)

  /** Calls `start()` of resource `i`. */
  pure def callStart(s: State, i: int): State = {
    val outOfOrder = 0.to(i - 1).exists(j => not(isUp(s.res.get(j))))
    val s1 = setRes(s, i, { ...s.res.get(i), starting: true })
    { ...s1, startedOutOfOrder: s.startedOutOfOrder or outOfOrder }
  }

  /**
   * `stopResources()` call `id` goes on: pops the last started resource and
   * calls its `stop()`, or is done.
   */
  pure def popAndStop(s: State, id: int): State = {
    val l = s.loops.get(id)
    val n = s.started.length()
    if (n == 0) {
      setLoop(s, id, { ...l, current: NONE, done: true })
    } else {
      val r = s.started[n - 1]
      val s1 = { ...s, started: s.started.slice(0, n - 1) }
      val res = s1.res.get(r)
      val s2 = setRes(s1, r, { ...res, stops: res.stops + 1, stopRunning: true })
      setLoop(s2, id, { ...l, current: r })
    }
  }

  /** Calls `stopResources()`. Its id is the number of calls before. */
  pure def newLoop(s: State): State = {
    val id = s.loops.keys().size()
    popAndStop({ ...s, loops: s.loops.put(id, { current: NONE, done: false, ok: true }) }, id)
  }

  /**
   * Calls `startResources()`. Its id is the number of calls before. Without
   * resources, it resolves at once.
   */
  pure def newRun(s: State): State = {
    val id = s.runs.keys().size()
    if (s.bounds.resources == 0)
      { ...s, runs: s.runs.put(id, { status: "resolved", current: 0, loop: NONE }), starting: id }
    else {
      val s1 = { ...s, runs: s.runs.put(id, { status: "starting", current: 0, loop: NONE }), starting: id }
      callStart(s1, 0)
    }
  }

  /**
   * The `catch` of `start()`. The call added the handlers, and started the
   * resources (`added` and `first`, see `startCall`).
   */
  pure def startFails(s: State, k: int): State = {
    val c = s.calls[k]
    val s1 = if (not(s.stopping)) { ...s, handlers: false } else s
    val id = s1.loops.keys().size()
    val s2 = newLoop({ ...s1, starting: NONE })
    setCall(s2, k, { ...c, pc: "rollback", loop: id })
  }

  /** `onSignal()` calls `beforeShutdown()` of `order[i]`, or drains. */
  pure def callBefore(s: State, i: int): State = {
    val sd = s.shutdown
    if (i < sd.order.length()) {
      val r = sd.order[i]
      val s1 = setRes(s, r, { ...s.res.get(r), befores: s.res.get(r).befores + 1 })
      setShutdown(s1, { ...sd, phase: "beforeRes", i: i })
    } else {
      // ctl.stop(): server.close() stops listening at once, and the drain
      // waits for the connections. It does not fail here: it rejects only
      // when the server was closed already, by `app.stop()`, which is left
      // out.
      setShutdown({ ...s, listening: false }, { ...sd, phase: "drain" })
    }
  }

  /** `onSignal()` calls `afterShutdown()` of `order[i]`, or exits. */
  pure def callAfter(s: State, i: int): State = {
    val sd = s.shutdown
    if (i < sd.order.length()) {
      val r = sd.order[i]
      val s1 = setRes(s, r, { ...s.res.get(r), afters: s.res.get(r).afters + 1 })
      val s2 = { ...s1, afterDuringStop: s.afterDuringStop or anyStopRunning(s) }
      setShutdown(s2, { ...sd, phase: "afterRes", i: i })
    } else {
      val s1 = { ...s, handlers: false, exitCode: if (sd.ok) 0 else 1 }
      setShutdown(s1, { ...sd, phase: "exited" })
    }
  }

  // ---------------------------------------------------------------------
  // State
  // ---------------------------------------------------------------------

  var s: State

  pure def initialState(bounds: Bounds): State = {
    bounds: bounds,
    res: 0.to(bounds.resources - 1).mapBy(_ => newRes),
    started: [],
    starting: NONE,
    runs: Map(),
    loops: Map(),
    calls: [],
    handlers: false,
    stopping: false,
    listening: false,
    shutdown: noShutdown,
    exitCode: NONE,
    faults: 0,
    startedOutOfOrder: false,
    onStartWithoutAll: false,
    listenedWithoutAll: false,
    afterDuringStop: false,
  }

  action init = s' = initialState(SIMULATION)

  /** For random runs: 0 to 3 resources. */
  action simulationInit = {
    nondet resources = 0.to(SIMULATION.resources).oneOf()
    s' = initialState({ ...SIMULATION, resources: resources })
  }

  /** For TLC. */
  action initTlc = s' = initialState(TLC)

  pure def exited(s: State): bool = s.shutdown.phase == "exited"

  /** How a step can end: true is ok, false fails, while faults are left. */
  pure def canFail(s: State): Set[bool] =
    if (s.faults < s.bounds.maxFaults) Set(true, false) else Set(true)

  // ---------------------------------------------------------------------
  // User code
  // ---------------------------------------------------------------------

  /**
   * User code calls `start()`, after the calls before it are done, when the
   * server does not listen, and not after a signal: an app calls it at boot,
   * and again when it failed. Runs to the first `await`.
   *
   * So each call is `first` and `added` in the code: the call before it
   * failed, which set `starting` to NONE and removed the handlers (a signal
   * while it ran does not get here). `maxStarts` checks a retry after a
   * failure, not a `start()` on an app that runs: see README.md.
   */
  action startCall: bool = all {
    not(exited(s)),
    not(s.stopping),
    not(s.listening),
    s.calls.length() < s.bounds.maxStarts,
    s.calls.foldl(true, (acc, c) => acc and (c.pc == "resolved" or c.pc == "rejected")),
    {
      val s2 = newRun({ ...s, handlers: true })
      val c: Call = { pc: "run", runId: s2.starting, loop: NONE }
      s' = { ...s2, calls: s2.calls.append(c) }
    },
  }

  /** `SIGTERM` or `SIGINT` while the handlers are added. Runs `onSignal()`. */
  action signal: bool = all {
    not(exited(s)),
    s.handlers,
    not(s.stopping),
    {
      val sd = {
        ...noShutdown,
        sawListening: s.listening,
        order: reversed(s.started),
      }
      val s1 = { ...s, stopping: true }
      // Never listened: no beforeShutdown, drain, onShutdown or stops.
      s' = if (s.listening) setShutdown(s1, { ...sd, phase: "delay" })
        else setShutdown(s1, { ...sd, phase: "afterApp" })
    },
  }

  // ---------------------------------------------------------------------
  // Promises settle
  // ---------------------------------------------------------------------

  /** The `start()` of the resource that run `id` waits for settles. */
  action resourceStartSettles(id: int, ok: bool): bool = {
    val rn = s.runs.get(id)
    val i = rn.current
    val r = s.res.get(i)
    all {
      rn.status == "starting",
      val s1 = setRes(fault(s, ok), i, { ...r, starting: false })
      if (ok) {
        val s2 = setRes(s1, i, { ...s1.res.get(i), startOk: r.startOk + 1 })
        val s3 = { ...s2, started: s2.started.append(i) }
        s' = if (i + 1 < s.bounds.resources)
            callStart(setRun(s3, id, { ...rn, current: i + 1 }), i + 1)
          else
            setRun(s3, id, { ...rn, status: "resolved" })
      } else {
        // The catch in startResources() stops the ones that started.
        val loopId = s1.loops.keys().size()
        s' = setRun(newLoop(s1), id, { ...rn, status: "rollback", loop: loopId })
      }
    }
  }

  /** The rollback of run `id` is done: it rejects with the error. */
  action runRejects(id: int): bool = {
    val rn = s.runs.get(id)
    all {
      rn.status == "rollback",
      s.loops.get(rn.loop).done,
      s' = setRun(s, id, { ...rn, status: "rejected" }),
    }
  }

  /**
   * The `stop()` that `stopResources()` call `id` waits for settles. When
   * it fails or times out, `destroy()` is called. The loop goes on.
   */
  action stopSettles(id: int, ok: bool): bool = {
    val l = s.loops.get(id)
    all {
      not(l.done),
      l.current != NONE,
      {
        val r = s.res.get(l.current)
        val r1 = if (ok) { ...r, stopRunning: false }
          else { ...r, stopRunning: false, stopFails: r.stopFails + 1, destroys: r.destroys + 1 }
        val s1 = setLoop(setRes(fault(s, ok), l.current, r1), id, { ...l, ok: l.ok and ok })
        s' = popAndStop(s1, id)
      },
    }
  }

  /** `start()` call `k` goes on after the promise it waits for settled. */
  action callResumes(k: int, ok: bool): bool = {
    val c = s.calls[k]
    if (c.pc == "run") {
      val rn = s.runs.get(c.runId)
      any {
        all {
          rn.status == "resolved",
          ok,
          val s1 = { ...s, onStartWithoutAll: s.onStartWithoutAll or not(allUp(s)) }
          s' = setCall(s1, k, { ...c, pc: "onStart" }),
        },
        all { rn.status == "rejected", ok, s' = startFails(s, k) },
      }
    } else if (c.pc == "onStart") {
      s' = if (ok) setCall(s, k, { ...c, pc: "listen" }) else startFails(fault(s, ok), k)
    } else if (c.pc == "listen") {
      if (ok) {
        val s1 = { ...s, listening: true, listenedWithoutAll: s.listenedWithoutAll or not(allUp(s)) }
        s' = setCall(s1, k, { ...c, pc: "resolved" })
      } else {
        s' = startFails(fault(s, ok), k)
      }
    } else if (c.pc == "rollback") {
      all { ok, s.loops.get(c.loop).done, s' = setCall(s, k, { ...c, pc: "rejected" }) }
    } else {
      all { false, s' = s }
    }
  }

  /**
   * `onSignal()` goes on after the step it waits for. `ok` is false when a
   * hook failed: it is logged, and the next one runs.
   */
  action shutdownResumes(ok: bool): bool = {
    val sd = s.shutdown
    val hook = Set("beforeApp", "beforeRes", "onShutdown", "afterApp", "afterRes").contains(sd.phase)
    all {
      hook or ok,
      val s0 = setShutdown(fault(s, ok), { ...sd, ok: sd.ok and ok })
      if (sd.phase == "delay") {
        s' = setShutdown(s0, { ...s0.shutdown, phase: "beforeApp" })
      } else if (sd.phase == "beforeApp") {
        s' = callBefore(s0, 0)
      } else if (sd.phase == "beforeRes") {
        s' = callBefore(s0, sd.i + 1)
      } else if (sd.phase == "drain") {
        s' = setShutdown(s0, { ...s0.shutdown, phase: "onShutdown" })
      } else if (sd.phase == "onShutdown") {
        val id = s0.loops.keys().size()
        s' = setShutdown(newLoop(s0), { ...s0.shutdown, phase: "stops", loop: id })
      } else if (sd.phase == "stops") {
        val l = s.loops.get(sd.loop)
        all {
          l.done,
          s' = setShutdown(s0, { ...s0.shutdown, phase: "afterApp", ok: sd.ok and l.ok }),
        }
      } else if (sd.phase == "afterApp") {
        s' = callAfter(s0, 0)
      } else if (sd.phase == "afterRes") {
        s' = callAfter(s0, sd.i + 1)
      } else {
        all { false, s' = s }
      }
    }
  }

  // ---------------------------------------------------------------------
  // Steps
  // ---------------------------------------------------------------------

  action step = if (exited(s)) s' = s else any {
    startCall,
    signal,
    nondet ok = canFail(s).oneOf()
    any {
      shutdownResumes(ok),
      all { s.runs.keys() != Set(), nondet id = s.runs.keys().oneOf() resourceStartSettles(id, ok) },
      all { s.runs.keys() != Set(), nondet id = s.runs.keys().oneOf() runRejects(id) },
      all { s.loops.keys() != Set(), nondet id = s.loops.keys().oneOf() stopSettles(id, ok) },
      all { s.calls.length() > 0, nondet k = 0.to(s.calls.length() - 1).oneOf() callResumes(k, ok) },
    },
  }

  /**
   * For TLC: `step`, or nothing happens. A state where nothing can happen is
   * not a deadlock: user code waits for a promise that does not settle.
   * Random runs use `step`, so no run is spent on steps that do nothing.
   */
  action tlcStep = any { step, s' = s }

  // ---------------------------------------------------------------------
  // Properties
  // ---------------------------------------------------------------------

  /** `started` holds the resources that are up, in list order. */
  val startedMatchesUp = and {
    s.started.foldl(Set(), (acc, i) => acc.union(Set(i))) ==
      s.res.keys().filter(i => isUp(s.res.get(i))),
    s.started.length() == s.res.keys().filter(i => isUp(s.res.get(i))).size(),
    s.started.indices().forall(j => j == 0 or s.started[j - 1] < s.started[j]),
  }

  /**
   * `stop()` is only called for a resource whose `start()` resolved, and
   * once for each. A resource is not started again while it is up.
   */
  val stopOnlyStarted = s.res.keys().forall(i => {
    val r = s.res.get(i)
    r.stops <= r.startOk and r.startOk <= r.stops + 1 and not(r.starting and isUp(r))
  })

  /** One `stop()` at a time. */
  val oneStopAtATime = s.res.keys().filter(i => s.res.get(i).stopRunning).size() <= 1

  /** Last started, first stopped: no resource after a stopping one is up. */
  val reverseStopOrder = s.res.keys().forall(i =>
    s.res.get(i).stopRunning implies s.res.keys().forall(j => j > i implies not(isUp(s.res.get(j))))
  )

  /** `destroy()` is called for each `stop()` that failed or timed out. */
  val destroyWhenStopFails = s.res.keys().forall(i => s.res.get(i).destroys == s.res.get(i).stopFails)

  /**
   * A resource starts when the ones before it are up. `onStart()` and listen
   * run when all are up.
   */
  val startsInOrder = and {
    not(s.startedOutOfOrder),
    not(s.onStartWithoutAll),
    not(s.listenedWithoutAll),
  }

  /**
   * The shutdown hooks of a resource run once, only when it started, and
   * only when the signal came after it started.
   */
  val hooksOnlyForStarted = s.res.keys().forall(i => {
    val r = s.res.get(i)
    val inOrder = s.shutdown.order.indices().exists(j => s.shutdown.order[j] == i)
    and {
      r.befores <= 1,
      r.afters <= 1,
      (r.befores + r.afters > 0) implies (r.startOk > 0 and inOrder),
    }
  })

  /**
   * A shutdown that came when the app listened stops every resource before
   * it exits, and waits for each `stop()` (or its deadline).
   */
  val shutdownStopsAll = (exited(s) and s.shutdown.sawListening) implies
    s.res.keys().forall(i => not(isUp(s.res.get(i))) and not(s.res.get(i).stopRunning))

  /** The process exits with 1 when a hook or a `stop()` failed. */
  val exitCodeTells = exited(s) implies (s.exitCode == if (s.shutdown.ok) 0 else 1)

  val allInvariants = and {
    startedMatchesUp,
    stopOnlyStarted,
    oneStopAtATime,
    reverseStopOrder,
    destroyWhenStopFails,
    startsInOrder,
    hooksOnlyForStarted,
    shutdownStopsAll,
    exitCodeTells,
  }

  // ---------------------------------------------------------------------
  // A signal before the app listens
  //
  // These do not hold. `onSignal()` skips the stops when the server does
  // not listen yet, and does not stop `start()`. See README.md.
  // ---------------------------------------------------------------------

  /** Every resource that started is stopped before the process exits. */
  val allStoppedAtExit = exited(s) implies s.res.keys().forall(i => not(isUp(s.res.get(i))))

  /** `afterShutdown()` is not called while a `stop()` runs. */
  val noAfterShutdownDuringStop = not(s.afterDuringStop)

  /** The server does not start to listen after a signal. */
  val noListenAfterSignal =
    (s.stopping and not(s.shutdown.sawListening)) implies not(s.listening)
}
