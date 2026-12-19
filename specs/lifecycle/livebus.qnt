// -*- mode: Bluespec; -*-
/**
 * A model of `createSharedLiveBus()` in `@devmoods/fate`
 * (packages/@devmoods/fate/src/live.ts): its subscription to the event
 * stream backend, made again when it is lost, and the chain that publishes
 * the events one at a time. With `start()`, `beforeShutdown()` and `stop()`
 * of its `AppResource`, and `flush()`.
 *
 * Each step is one thing that can happen next in the event loop: the app
 * calls `start()`, `beforeShutdown()`, `stop()` or `flush()`, or sends an
 * event, the backend settles a promise or calls `onError`, the retry timer
 * fires, or a publish settles. The code that runs then, up to its next
 * `await`, is in the same step.
 *
 * See README.md for what is checked, and how to run it.
 */
module livebus {
  // ---------------------------------------------------------------------
  // Bounds
  // ---------------------------------------------------------------------

  type Bounds = {
    /** Calls of `start()`, `beforeShutdown()` and `stop()`, together. */
    maxAppCalls: int,
    /** `connect()` calls, from `start()` and the timer. */
    maxConnects: int,
    /** Failed `createSubscriber()` and `subscribe()` calls, and `onError`. */
    maxFaults: int,
    /** Events sent. */
    maxEvents: int,
    /** `flush()` calls, also the ones of `stop()`. */
    maxFlushes: int,
  }

  pure val SIMULATION: Bounds = { maxAppCalls: 6, maxConnects: 5, maxFaults: 3, maxEvents: 3, maxFlushes: 3 }

  /** For TLC, which checks every state, so they are smaller. */
  pure val TLC: Bounds = { maxAppCalls: 4, maxConnects: 3, maxFaults: 2, maxEvents: 2, maxFlushes: 2 }

  pure val NONE = -1

  // ---------------------------------------------------------------------
  // Types
  // ---------------------------------------------------------------------

  /**
   * A subscriber of the backend, from one `createSubscriber()` call.
   *
   * - `status`: creating (the call did not settle), open, closed (by the
   *   bus, by the backend, or a failed `subscribe()`), or rejected (the call
   *   rejected)
   * - `onErrors`: calls of `onError`
   * - `listening`: its `subscribe()` resolved, and it is open
   * - `connect`: the `connect()` call that made it
   */
  type Sub = { status: str, onErrors: int, listening: bool, connect: int }

  /**
   * One `connect()` call. `pc`: where it waits: creating (for
   * `createSubscriber()`), subscribing (for `subscribe()`), or resolved or
   * rejected. `created`: the `created` variable is set. `lost`: `onError`
   * set `lost`. `gen`: the `generation` when it was called. `start`: the
   * `start()` call that waits for it, or NONE for the timer.
   */
  type Connect = { pc: str, sub: int, created: bool, lost: bool, gen: int, start: int }

  /** One `start()` call that did not return at once. `epoch`: see `State`. */
  type Start = { pc: str, connect: int, epoch: int }

  /**
   * One `flush()` call. `seen`: the events sent when the loop last read
   * `last`. `before`: the events sent when it was called. `stop`: it is the
   * one of `stop()`.
   */
  type Flush = { pc: str, seen: int, before: int, stop: bool }

  type State = {
    bounds: Bounds,
    // The variables of the code
    stopped: bool,
    /** `subscriber`, or NONE for null. */
    subscriber: int,
    /** `retry` is set, and did not fire. */
    timer: bool,
    generation: int,
    // The rest
    subs: int -> Sub,
    connects: int -> Connect,
    starts: int -> Start,
    flushes: int -> Flush,
    /**
     * What the app called last: none, start, beforeShutdown or stop. Not
     * `start()` calls that return at once.
     */
    app: str,
    appCalls: int,
    /** `beforeShutdown()` and `stop()` calls, so the starts before them. */
    epoch: int,
    /** Events given to the chain, and the ones whose publish settled. */
    sent: int,
    settled: int,
    faults: int,
    /** `onError` threw. */
    threw: bool,
  }

  var s: State

  pure def initialState(bounds: Bounds): State = {
    bounds: bounds,
    stopped: true,
    subscriber: NONE,
    timer: false,
    generation: 0,
    subs: Map(),
    connects: Map(),
    starts: Map(),
    flushes: Map(),
    app: "none",
    appCalls: 0,
    epoch: 0,
    sent: 0,
    settled: 0,
    faults: 0,
    threw: false,
  }

  action init = s' = initialState(SIMULATION)

  action initTlc = s' = initialState(TLC)

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------

  pure def setSub(s: State, x: int, sub: Sub): State = { ...s, subs: s.subs.set(x, sub) }

  pure def setConnect(s: State, c: int, conn: Connect): State = { ...s, connects: s.connects.set(c, conn) }

  pure def inFlight(conn: Connect): bool = conn.pc == "creating" or conn.pc == "subscribing"

  /** The subscriber it makes is still wanted: `!stopped && gen === generation`. */
  pure def isCurrent(s: State, conn: Connect): bool = not(s.stopped) and conn.gen == s.generation

  pure def fault(s: State): State = { ...s, faults: s.faults + 1 }

  /** `created.close()`. */
  pure def closeSub(s: State, x: int): State = {
    val sub = s.subs.get(x)
    if (sub.status == "open") setSub(s, x, { ...sub, status: "closed", listening: false }) else s
  }

  /** `scheduleConnect()`. */
  pure def scheduleConnect(s: State): State = { ...s, timer: true }

  /**
   * `connect()` is called: it calls `createSubscriber()`, and waits for it.
   */
  pure def callConnect(s: State, start: int): State = {
    val c = s.connects.keys().size()
    val x = s.subs.keys().size()
    {
      ...s,
      subs: s.subs.put(x, { status: "creating", onErrors: 0, listening: false, connect: c }),
      connects: s.connects.put(c, { pc: "creating", sub: x, created: false, lost: false, gen: s.generation, start: start }),
    }
  }

  /**
   * `connect()` rejects. `start()` marks the bus stopped when no shutdown
   * came since. The timer logs, and tries again while the bus runs.
   */
  pure def connectRejects(s: State, c: int): State = {
    val conn = s.connects.get(c)
    val s1 = setConnect(s, c, { ...conn, pc: "rejected" })
    if (conn.start != NONE) {
      val st = s1.starts.get(conn.start)
      val s2 = { ...s1, starts: s1.starts.set(conn.start, { ...st, pc: "rejected" }) }
      if (conn.gen == s.generation) { ...s2, stopped: true } else s2
    } else if (isCurrent(s, conn)) {
      scheduleConnect(s1)
    } else {
      s1
    }
  }

  /** `connect()` resolves, and the `start()` that waits for it. */
  pure def connectResolves(s: State, c: int): State = {
    val conn = s.connects.get(c)
    val s1 = setConnect(s, c, { ...conn, pc: "resolved" })
    if (conn.start != NONE) {
      val st = s1.starts.get(conn.start)
      { ...s1, starts: s1.starts.set(conn.start, { ...st, pc: "resolved" }) }
    } else {
      s1
    }
  }

  /**
   * After `subscribe()` (or without it): throws when it was lost, closes
   * what is not wanted any more, or keeps it as `subscriber`.
   */
  pure def connectEnds(s: State, c: int): State = {
    val conn = s.connects.get(c)
    if (conn.lost) {
      connectRejects(closeSub(s, conn.sub), c)
    } else if (not(isCurrent(s, conn))) {
      connectResolves(closeSub(s, conn.sub), c)
    } else {
      connectResolves({ ...s, subscriber: conn.sub }, c)
    }
  }

  /**
   * The body of `beforeShutdown()`, which `stop()` also runs: marks the bus
   * stopped, stops the timer, and closes `subscriber`.
   */
  pure def shutDown(s: State): State = {
    val s1 = {
      ...s,
      stopped: true,
      timer: false,
      generation: s.generation + 1,
      subscriber: NONE,
      epoch: s.epoch + 1,
      appCalls: s.appCalls + 1,
    }
    if (s.subscriber != NONE) closeSub(s1, s.subscriber) else s1
  }

  /** `flush()` is called: it reads `last`, and waits for it. */
  pure def callFlush(s: State, stop: bool): State = {
    val f = s.flushes.keys().size()
    { ...s, flushes: s.flushes.put(f, { pc: "waiting", seen: s.sent, before: s.sent, stop: stop }) }
  }

  // ---------------------------------------------------------------------
  // The app
  // ---------------------------------------------------------------------

  /**
   * `resource.start()`. While the bus runs, it returns at once, which
   * changes nothing.
   */
  action start: bool = all {
    s.appCalls < s.bounds.maxAppCalls,
    s.stopped,
    s.connects.keys().size() < s.bounds.maxConnects,
    val st = s.starts.keys().size()
    val s1 = {
      ...s,
      stopped: false,
      app: "start",
      appCalls: s.appCalls + 1,
      starts: s.starts.put(st, { pc: "waiting", connect: s.connects.keys().size(), epoch: s.epoch }),
    }
    s' = callConnect(s1, st),
  }

  /** `resource.beforeShutdown()`. */
  action beforeShutdown: bool = all {
    s.appCalls < s.bounds.maxAppCalls,
    s' = { ...shutDown(s), app: "beforeShutdown" },
  }

  /**
   * `resource.stop()`: the same as `beforeShutdown()`, for a rollback that
   * only calls `stop()`, and then `flush()`.
   */
  action stop: bool = all {
    s.appCalls < s.bounds.maxAppCalls,
    s.flushes.keys().size() < s.bounds.maxFlushes,
    s' = callFlush({ ...shutDown(s), app: "stop" }, true),
  }

  /** `flush()`. */
  action flush: bool = all {
    s.flushes.keys().size() < s.bounds.maxFlushes,
    s' = callFlush(s, false),
  }

  /**
   * `bus.update()` and the others: `afterCommit` calls `send`, which adds
   * the publish to the chain.
   */
  action send: bool = all {
    s.sent < s.bounds.maxEvents,
    s' = { ...s, sent: s.sent + 1 },
  }

  // ---------------------------------------------------------------------
  // The backend, the timer and the chain
  // ---------------------------------------------------------------------

  /**
   * `createSubscriber()` settles, and `connect()` goes on: it calls
   * `subscribe()` when the subscriber is wanted, and else ends. A subscriber
   * that got `onError` while it was made can still resolve (Redis).
   */
  action createSettles(c: int, ok: bool): bool = {
    val conn = s.connects.get(c)
    val sub = s.subs.get(conn.sub)
    all {
      conn.pc == "creating",
      ok or s.faults < s.bounds.maxFaults,
      if (not(ok)) {
        val s1 = if (sub.status == "creating") setSub(fault(s), conn.sub, { ...sub, status: "rejected" }) else fault(s)
        s' = connectRejects(s1, c)
      } else {
        val s1 = if (sub.status == "creating") setSub(s, conn.sub, { ...sub, status: "open" }) else s
        val s2 = setConnect(s1, c, { ...conn, created: true })
        if (isCurrent(s2, conn)) {
          s' = setConnect(s2, c, { ...conn, created: true, pc: "subscribing" })
        } else {
          s' = connectEnds(s2, c)
        }
      },
    }
  }

  /**
   * `subscribe()` settles, and `connect()` goes on. It rejects when the
   * subscriber was closed; a failed `LISTEN` or `SUBSCRIBE` closes it,
   * without `onError`.
   */
  action subscribeSettles(c: int, ok: bool): bool = {
    val conn = s.connects.get(c)
    val sub = s.subs.get(conn.sub)
    all {
      conn.pc == "subscribing",
      ok implies sub.status == "open",
      ok or sub.status != "open" or s.faults < s.bounds.maxFaults,
      if (ok) {
        val s1 = setSub(s, conn.sub, { ...sub, listening: true })
        s' = connectEnds(s1, c)
      } else {
        val s1 = if (sub.status == "open") setSub(fault(s), conn.sub, { ...sub, status: "closed" }) else s
        s' = connectRejects(closeSub(s1, conn.sub), c)
      },
    }
  }

  /**
   * The backend closes subscriber `x` and calls `onError`: its connection
   * failed, or `backend.close()`. Also while `createSubscriber()` waits.
   */
  action onError(x: int): bool = {
    val sub = s.subs.get(x)
    val c = sub.connect
    val conn = s.connects.get(c)
    all {
      sub.status == "creating" or sub.status == "open",
      s.faults < s.bounds.maxFaults,
      val s1 = setConnect(setSub(fault(s), x, { ...sub, status: "closed", listening: false, onErrors: sub.onErrors + 1 }), c, { ...conn, lost: true })
      if (s.subscriber == x) {
        s' = scheduleConnect({ ...s1, subscriber: NONE })
      } else {
        s' = s1
      },
    }
  }

  /** The timer fires, and calls `connect()`. */
  action timerFires: bool = all {
    s.timer,
    s.connects.keys().size() < s.bounds.maxConnects,
    s' = callConnect({ ...s, timer: false }, NONE),
  }

  /** The publish of the first event that is not settled settles. */
  action publishSettles: bool = all {
    s.settled < s.sent,
    s' = { ...s, settled: s.settled + 1 },
  }

  /**
   * `await current` in `flush()` goes on: it is done when no event was sent
   * since it read `last`, and else reads it again.
   */
  action flushResumes(f: int): bool = {
    val fl = s.flushes.get(f)
    all {
      fl.pc == "waiting",
      s.settled >= fl.seen,
      val fl1 = if (fl.seen == s.sent) { ...fl, pc: "done" } else { ...fl, seen: s.sent }
      s' = { ...s, flushes: s.flushes.set(f, fl1) },
    }
  }

  // ---------------------------------------------------------------------
  // Steps
  // ---------------------------------------------------------------------

  action step = any {
    start,
    beforeShutdown,
    stop,
    flush,
    send,
    publishSettles,
    timerFires,
    all {
      s.connects.keys().size() > 0,
      nondet c = s.connects.keys().oneOf()
      nondet ok = Set(true, false).oneOf()
      any { createSettles(c, ok), subscribeSettles(c, ok) },
    },
    all {
      s.subs.keys().size() > 0,
      nondet x = s.subs.keys().oneOf()
      onError(x),
    },
    all {
      s.flushes.keys().size() > 0,
      nondet f = s.flushes.keys().oneOf()
      flushResumes(f),
    },
  }

  action tlcStep = any { step, s' = s }

  // ---------------------------------------------------------------------
  // Properties
  // ---------------------------------------------------------------------

  /** `connect()` calls in flight whose subscriber is still wanted. */
  pure def currentConnects(s: State): Set[int] =
    s.connects.keys().filter(c => inFlight(s.connects.get(c)) and isCurrent(s, s.connects.get(c)))

  /** `onError` never throws. */
  val onErrorDoesNotThrow = not(s.threw)

  /**
   * Every subscriber that is open, or being made, is `subscriber`, or a
   * `connect()` in flight has it, and closes it or keeps it.
   */
  val noLeakedSubscribers = s.subs.keys().forall(x => {
    val sub = s.subs.get(x)
    (sub.status == "open" or sub.status == "creating") implies or {
      s.subscriber == x,
      s.connects.keys().exists(c => s.connects.get(c).sub == x and inFlight(s.connects.get(c))),
    }
  })

  /** At most one subscription: `subscriber`, or one being made. */
  val oneSubscription = currentConnects(s).size() + (if (s.subscriber != NONE) 1 else 0) <= 1

  /** `subscriber` is open, and listens. */
  val subscriberListens = s.subscriber != NONE implies s.subs.get(s.subscriber).listening

  /**
   * While the bus runs, it is subscribed, or it subscribes, or it waits to
   * try again. It never gives up.
   */
  val keepsTrying = not(s.stopped) implies or {
    s.subscriber != NONE,
    s.timer,
    currentConnects(s).size() > 0,
  }

  /** A `start()` that resolved, with no shutdown since, leaves the bus running. */
  val startedRuns = s.starts.keys().exists(st => s.starts.get(st).pc == "resolved" and s.starts.get(st).epoch == s.epoch) implies not(s.stopped)

  /**
   * After `beforeShutdown()` or `stop()`, nothing is open, and nothing will
   * be: no `subscriber`, no timer, and a `connect()` in flight closes what
   * it makes.
   */
  val releasedAtShutdown = (s.app == "beforeShutdown" or s.app == "stop") implies and {
    s.stopped,
    s.subscriber == NONE,
    not(s.timer),
    currentConnects(s).size() == 0,
  }

  /** `onError` is called at most once for each subscriber. */
  val errorAtMostOnce = s.subs.keys().forall(x => s.subs.get(x).onErrors <= 1)

  /** A `flush()` that is done waited for the events sent before it was called. */
  val flushWaits = s.flushes.keys().forall(f => s.flushes.get(f).pc == "done" implies s.settled >= s.flushes.get(f).before)

  val allInvariants = and {
    onErrorDoesNotThrow,
    noLeakedSubscribers,
    oneSubscription,
    subscriberListens,
    keepsTrying,
    startedRuns,
    releasedAtShutdown,
    errorAtMostOnce,
    flushWaits,
  }
}
