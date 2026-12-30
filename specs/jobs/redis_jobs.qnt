// -*- mode: Bluespec; -*-
/**
 * A model of `RedisJobBackend` in `@devmoods/express-extras`
 * (packages/@devmoods/express-extras/src/redis-jobs.ts): the sorted sets of
 * a queue, the lock hash and the keys, the Lua scripts, workers with their
 * loop, leases and heartbeats, `SUBSCRIBE` for wakeups, and
 * `retryFailedJob()`, `retryFailedJobs()` and `deleteFailedJobs()`.
 *
 * Each Redis command or Lua script is one step: Redis runs them one at a
 * time. Time is not counted: a scheduled job becomes due, and a lease ends,
 * in a step of their own, at any time. A timer of a worker can fire at any
 * time.
 *
 * A job in Redis is its JSON payload, the `raw` string. Here it is a
 * number made of the job, how many times it was retried from the failed
 * set (`gen`), and `attempt`: see `rawOf()`.
 *
 * See README.md for what is checked, and how to run it.
 */
module redis_jobs {
  import common.* from "./common"

  // ---------------------------------------------------------------------
  // Types
  // ---------------------------------------------------------------------

  /** One run in `processJob()`. Its result is "running" until the job returns. */
  type Run = {
    worker: int,
    raw: int,
    lock: int,
    result: str,
  }

  type State = {
    bounds: Bounds,
    // The keys of one queue
    ready: Set[int],
    scheduled: Set[int],
    /** The jobs in `scheduled` that are due. */
    dueScheduled: Set[int],
    processing: Set[int],
    /** The jobs in `processing` whose lease ended. */
    leaseEnded: Set[int],
    failed: Set[int],
    /** The `locks` hash: raw -> lock id. */
    locks: int -> int,
    /** `<prefix>key:<jid>` of the jobs with the key. */
    keyHeld: bool,
    /** PUBLISH commands on their way to Redis. */
    publishes: int,
    /** Started `retry()` calls, with the failed jobs their ZSCAN found. */
    retryScans: int -> Set[int],
    workers: int -> Worker,
    runs: int -> Run,
    jobs: int -> JobInfo,
    // Only for the properties
    /** For the jobs in processing: the run that took it with its claim, or NO_RUN. */
    owner: int -> int,
    enqueues: int,
    adminCalls: int,
    faults: int,
    fenceViolated: bool,
  }

  // ---------------------------------------------------------------------
  // Payloads
  // ---------------------------------------------------------------------

  /** The payload of job `j`, retried `gen` times, after `attempt` failed runs. */
  pure def rawOf(j: int, gen: int, attempt: int): int = j * 100 + gen * 10 + attempt
  pure def jobOf(raw: int): int = raw / 100
  pure def genOf(raw: int): int = (raw / 10) % 10
  pure def attemptOf(raw: int): int = raw % 10

  pure def isKeyed(s: State, raw: int): bool = s.jobs.get(jobOf(raw)).keyed

  pure def lockOf(s: State, raw: int): int =
    if (s.locks.keys().contains(raw)) s.locks.get(raw) else -1

  /** Jobs that wait or run. */
  pure def pending(s: State): Set[int] = s.ready.union(s.scheduled).union(s.processing)

  /** What the claim script takes: ready, due, or the lease ended. */
  pure def claimable(s: State): Set[int] = s.ready.union(s.dueScheduled).union(s.leaseEnded)

  /**
   * A run holds the lease: it renews it, or it ends the job right after
   * the last heartbeat. Its lease only ends when the worker stalls.
   */
  pure def heldByLiveRun(s: State, raw: int): bool = and {
    s.processing.contains(raw),
    not(s.leaseEnded.contains(raw)),
    s.runs.keys().exists(id => {
      val rn = s.runs.get(id)
      rn.raw == raw and rn.lock == lockOf(s, raw)
        and s.workers.get(rn.worker).alive
    }),
  }

  pure def setWorker(s: State, w: int, wk: Worker): State =
    { ...s, workers: s.workers.set(w, wk) }

  pure def setJob(s: State, j: int, info: JobInfo): State =
    { ...s, jobs: s.jobs.set(j, info) }

  /**
   * PUBLISH runs in Redis: it reaches every worker that is subscribed. The
   * step of the PUBLISH is the delay, so the message is there at once.
   */
  pure def notifyAll(s: State): State =
    { ...s, workers: s.workers.keys().mapBy(w => notifyNow(s.workers.get(w))) }

  // ---------------------------------------------------------------------
  // State and initial state
  // ---------------------------------------------------------------------

  var s: State

  pure def initialState(bounds: Bounds): State = {
    bounds: bounds,
    ready: Set(),
    scheduled: Set(),
    dueScheduled: Set(),
    processing: Set(),
    leaseEnded: Set(),
    failed: Set(),
    locks: Map(),
    keyHeld: false,
    publishes: 0,
    retryScans: Map(),
    workers: bounds.workers.mapBy(_ => if (bounds.listening) listeningWorker else startedWorker),
    runs: Map(),
    jobs: Map(),
    owner: Map(),
    enqueues: 0,
    adminCalls: 0,
    faults: 0,
    fenceViolated: false,
  }

  action init = s' = initialState(SIMULATION_BOUNDS)

  /** For `quint run`: 2 workers, or 1 worker with `concurrency` 2. */
  action simulationInit = {
    nondet bounds = Set(SIMULATION_BOUNDS, CONCURRENT_BOUNDS).oneOf()
    s' = initialState(bounds)
  }

  /** For TLC: see the bounds in common.qnt. */
  action initFaults = s' = initialState(TLC_FAULT_BOUNDS)

  action initJobs = s' = initialState(TLC_JOB_BOUNDS)

  // ---------------------------------------------------------------------
  // enqueue(), and the admin methods
  // ---------------------------------------------------------------------

  /** ZADD to the ready or the scheduled set. */
  pure def add(s: State, raw: int, scheduled: bool): State =
    if (scheduled) { ...s, scheduled: s.scheduled.union(Set(raw)) }
    else { ...s, ready: s.ready.union(Set(raw)) }

  /**
   * `enqueue()`: ZADD, and a PUBLISH sent in the same tick, so Redis runs it
   * after. With a key, the `enqueueKeyScript` (SET NX on the key, then
   * ZADD), and the PUBLISH after its reply, when it added the job. The
   * script can be sent twice (EVALSHA, NOSCRIPT, then EVAL), so a PUBLISH
   * sent with it could run before the job is added.
   */
  action enqueue(keyed: bool, scheduled: bool): bool = all {
    s.enqueues < s.bounds.maxJobs,
    val j = s.enqueues
    val s1 = { ...s, enqueues: j + 1 }
    // 0 from the script: a job with the key waits or runs
    if (keyed and s.keyHeld) s' = s1
    else s' = {
      ...add(s1, rawOf(j, 0, 0), scheduled),
      jobs: s.jobs.put(j, newJob(keyed)),
      keyHeld: s.keyHeld or keyed,
      publishes: s.publishes + 1,
    },
  }

  /** A PUBLISH runs in Redis. */
  action publish: bool = all {
    s.publishes > 0,
    s' = { ...notifyAll(s), publishes: s.publishes - 1 },
  }

  /**
   * `retryFailedJob(id)` or `retryFailedJobs()` starts: ZSCAN of the failed
   * set. `target` is a job, or ALL. The id of a job with a key is the key,
   * so it finds every failed job with the key.
   */
  action retryScan(target: int): bool = all {
    s.adminCalls < s.bounds.maxAdmin,
    val found = s.failed.filter(raw =>
      target == ALL or (if (isKeyed(s, raw)) target == KEY_ID else jobOf(raw) == target)
    )
    s' = { ...s, retryScans: s.retryScans.put(s.adminCalls, found), adminCalls: s.adminCalls + 1 },
  }

  /**
   * The `retryScript` of a `retry()` call: a job that is still failed, and
   * whose key is free, gets all its retries again in the ready set. Then
   * the PUBLISH, when it moved any.
   */
  action retryApply(call: int): bool = all {
    s.retryScans.keys().contains(call),
    val found = s.retryScans.get(call)
    val s0 = { ...s, retryScans: s.retryScans.keys().exclude(Set(call)).mapBy(c => s.retryScans.get(c)) }
    val r = retryScript(s0, found)
    s' = if (r.moved > 0) { ...r.st, publishes: r.st.publishes + 1 } else r.st,
  }

  /**
   * The `retryScript`, of the payloads in `found`. `moved`: how many it
   * moved.
   */
  pure def retryScript(s0: State, found: Set[int]): { st: State, moved: int } =
    found.fold({ st: s0, moved: 0 }, (acc, raw) => {
      val t = acc.st
      if (t.failed.contains(raw) and (not(isKeyed(t, raw)) or not(t.keyHeld))) {
        val retried = rawOf(jobOf(raw), genOf(raw) + 1, 0)
        val t1 = {
          ...t,
          failed: t.failed.exclude(Set(raw)),
          ready: t.ready.union(Set(retried)),
          keyHeld: t.keyHeld or isKeyed(t, raw),
        }
        { st: setJob(t1, jobOf(raw), { ...t1.jobs.get(jobOf(raw)), failedRuns: 0, permanent: false }), moved: acc.moved + 1 }
      }
      else acc
    })

  /** `deleteFailedJobs()`: ZREMRANGEBYSCORE on the failed set. */
  action deleteFailed: bool = all {
    s.adminCalls < s.bounds.maxAdmin,
    s' = {
      ...s.failed.fold(s, (acc, raw) => setJob(acc, jobOf(raw), { ...acc.jobs.get(jobOf(raw)), removed: true })),
      failed: Set(),
      adminCalls: s.adminCalls + 1,
    },
  }

  // ---------------------------------------------------------------------
  // Time
  // ---------------------------------------------------------------------

  /** A scheduled job, or one that waits to retry, becomes due. */
  action becomesDue(raw: int): bool = all {
    s.scheduled.contains(raw),
    not(s.dueScheduled.contains(raw)),
    s' = { ...s, dueScheduled: s.dueScheduled.union(Set(raw)) },
  }

  /**
   * The lease of `raw` ends. While a run still renews it, only when the
   * worker stalls for longer than `leaseMs`: a fault.
   */
  action leaseEnds(raw: int): bool = all {
    s.processing.contains(raw),
    not(s.leaseEnded.contains(raw)),
    val stall = heldByLiveRun(s, raw)
    all {
      stall implies s.faults < s.bounds.maxFaults,
      s' = {
        ...s,
        leaseEnded: s.leaseEnded.union(Set(raw)),
        faults: if (stall) s.faults + 1 else s.faults,
      },
    },
  }

  // ---------------------------------------------------------------------
  // The worker loop, in start()
  // ---------------------------------------------------------------------

  /**
   * `claimScript`: moves due and abandoned jobs to the ready set, then
   * takes one. Without a job, it returns when the next scheduled job or
   * lease is due.
   */
  pure def claimScript(s: State, picked: Set[int], lock: int, owner: int): State = {
    val moved = s.dueScheduled.union(s.leaseEnded)
    val t = {
      ...s,
      ready: s.ready.union(moved).exclude(picked),
      scheduled: s.scheduled.exclude(s.dueScheduled),
      dueScheduled: Set(),
      processing: s.processing.exclude(s.leaseEnded).union(picked),
      leaseEnded: Set(),
      // HDEL of the moved jobs, HSET of the claimed one
      locks: s.locks.keys().exclude(s.leaseEnded).union(picked).mapBy(raw =>
        if (picked.contains(raw)) lock else s.locks.get(raw)
      ),
      owner: s.owner.keys().exclude(s.leaseEnded).union(picked).mapBy(raw =>
        if (picked.contains(raw)) owner else s.owner.get(raw)
      ),
    }
    t
  }

  /** HDEL, and the owner is not kept for a job that is not in processing. */
  pure def unlock(s: State, raw: int): State = {
    ...s,
    locks: s.locks.keys().exclude(Set(raw)).mapBy(r => s.locks.get(r)),
    owner: s.owner.keys().exclude(Set(raw)).mapBy(r => s.owner.get(r)),
  }

  /**
   * A lock id for a claim: `randomUUID()`, so not one that the hash or a
   * run has. The smallest such number, so ids are used again.
   */
  pure def newLockId(s: State): int =
    firstFree(s.locks.keys().map(raw => s.locks.get(raw)).union(s.runs.keys().map(id => s.runs.get(id).lock)))

  /**
   * One turn of the loop. At `concurrency`, it waits for a job to end.
   * Otherwise `jobsChanged = false`, and the claim. `outcome` is ok, error
   * (it did not run) or lostReply (it ran, but the worker got an error or
   * gave up). After an error, it waits `pollMs`.
   */
  action claimStep(w: int, outcome: str): bool = {
    val wk = s.workers.get(w)
    all {
      wk.alive,
      wk.pc == "loop",
      outcome != "ok" implies s.faults < s.bounds.maxFaults,
      val faults = if (outcome == "ok") s.faults else s.faults + 1
      // wait(0, Promise.race(inFlight)): no timer
      if (wk.inFlight >= s.bounds.concurrency)
        s' = setWorker(s, w, sleep(wk, "none", Set()))
      else if (outcome == "error")
        s' = { ...setWorker(s, w, sleep({ ...wk, jobsChanged: false }, "poll", Set())), faults: faults }
      else {
        val free = claimable(s)
        val lock = newLockId(s)
        val id = firstFree(s.runs.keys())
        nondet picked = (if (free.size() == 0) Set(Set()) else free.map(raw => Set(raw))).oneOf()
        // Lock ids are only counted when a claim takes jobs, so the states of
        // an idle worker do not grow
        val s1 = { ...s, faults: faults }
        if (outcome == "lostReply")
          s' = setWorker(claimScript(s1, picked, lock, NO_RUN), w, sleep({ ...wk, jobsChanged: false }, "poll", Set()))
        else {
          val s2 = claimScript(s1, picked, lock, id)
          if (picked.size() > 0) {
            nondet raw = picked.oneOf()
            s' = {
              ...setWorker(s2, w, { ...wk, jobsChanged: false, inFlight: wk.inFlight + 1 }),
              runs: s2.runs.put(id, { worker: w, raw: raw, lock: lock, result: "running" }),
            }
          }
          // A wakeup while it claimed comes after this step, and wakes it
          else
            s' = setWorker(s2, w, sleep({ ...wk, jobsChanged: false }, if (wk.listening) "idle" else "poll", s2.scheduled.union(s2.processing)))
        }
      },
    }
  }

  // ---------------------------------------------------------------------
  // A job that runs: processJob()
  // ---------------------------------------------------------------------

  /** The heartbeat: `renewScript`, also one sent just before the job ended. */
  action heartbeat(id: int): bool = {
    val rn = s.runs.get(id)
    all {
      s.workers.get(rn.worker).alive,
      if (lockOf(s, rn.raw) != rn.lock) s' = s
      else if (not(s.processing.contains(rn.raw)))
        s' = unlock(s, rn.raw)
      else
        s' = {
          ...s,
          leaseEnded: s.leaseEnded.exclude(Set(rn.raw)),
          fenceViolated: s.fenceViolated or s.owner.get(rn.raw) != id,
        },
    }
  }

  /** The job function returns, or throws. */
  action jobReturns(id: int, result: str): bool = {
    val rn = s.runs.get(id)
    val j = jobOf(rn.raw)
    all {
      rn.result == "running",
      JOB_RESULTS.contains(result),
      s.workers.get(rn.worker).alive,
      s' = {
        ...setJob(s, j, { ...s.jobs.get(j), failedRuns: s.jobs.get(j).failedRuns + (if (result == "success") 0 else 1) }),
        runs: s.runs.set(id, { ...rn, result: result }),
      },
    }
  }

  /**
   * `finishScript`: when the run still holds the lock, HDEL, then ZREM from
   * processing and, when that removed it, ZADD of `next` and DEL of the key.
   */
  pure def finishScript(s: State, id: int, nextRaw: int, nextSet: str, delKey: bool): State = {
    val rn = s.runs.get(id)
    if (lockOf(s, rn.raw) != rn.lock) s
    else {
      val t = unlock(s, rn.raw)
      if (not(t.processing.contains(rn.raw))) t
      else {
        val j = jobOf(rn.raw)
        val t1 = {
          ...setJob(t, j, { ...t.jobs.get(j), permanent: rn.result == "permanent" }),
          processing: t.processing.exclude(Set(rn.raw)),
          leaseEnded: t.leaseEnded.exclude(Set(rn.raw)),
          keyHeld: t.keyHeld and not(delKey),
          fenceViolated: t.fenceViolated or s.owner.get(rn.raw) != id,
        }
        if (nextSet == "failed") { ...t1, failed: t1.failed.union(Set(nextRaw)) }
        else if (nextSet == "scheduled") { ...t1, scheduled: t1.scheduled.union(Set(nextRaw)) }
        else setJob(t1, j, { ...t1.jobs.get(j), done: true })
      }
    }
  }

  /**
   * `finish()`: of a job that is done, or of one that failed (a retry after
   * a delay, or the failed set, and then the key is freed). `outcome` is ok,
   * error (it did not run) or lostReply (it ran, but the worker got an error
   * or gave up). An error is logged: the job is then still reserved, and
   * runs again when its lease ends.
   */
  action finishStep(id: int, outcome: str): bool = {
    val rn = s.runs.get(id)
    all {
      rn.result != "running",
      s.workers.get(rn.worker).alive,
      outcome != "ok" implies s.faults < s.bounds.maxFaults,
      val s0 = if (outcome == "ok") s else { ...s, faults: s.faults + 1 }
      val attempt = attemptOf(rn.raw) + 1
      val failed = rn.result == "permanent" or attempt > s.bounds.maxRetries
      val keyed = isKeyed(s0, rn.raw)
      val s1 =
        if (outcome == "error") s0
        else if (rn.result == "success") finishScript(s0, id, -1, "", keyed)
        else finishScript(
          s0,
          id,
          rawOf(jobOf(rn.raw), genOf(rn.raw), attempt),
          if (failed) "failed" else "scheduled",
          keyed and failed,
        )
      s' = endRun(s1, id),
    }
  }

  /** The run is done: `inFlight.delete()`, then `onJobsChanged()`. */
  pure def endRun(s: State, id: int): State = {
    val rn = s.runs.get(id)
    val wk = s.workers.get(rn.worker)
    setWorker(dropRuns(s, Set(id)), rn.worker, onJobsChanged({ ...wk, inFlight: wk.inFlight - 1 }))
  }

  /**
   * Runs that ended are dropped, and their ids used again, so the model
   * checker does not see states that only differ in old runs. A job they
   * held keeps its lock: no run holds it.
   */
  pure def dropRuns(s: State, ids: Set[int]): State = {
    ...s,
    runs: s.runs.keys().exclude(ids).mapBy(id => s.runs.get(id)),
    owner: s.owner.keys().mapBy(raw => if (ids.contains(s.owner.get(raw))) NO_RUN else s.owner.get(raw)),
  }

  // ---------------------------------------------------------------------
  // Timers, wakeups, SUBSCRIBE, crashes
  // ---------------------------------------------------------------------

  /** The timer of `wait(ms)` fires. */
  action timerFires(w: int): bool = all {
    s.workers.get(w).alive,
    s.workers.get(w).pc == "sleep",
    s.workers.get(w).timer != "none",
    s' = setWorker(s, w, wakeUp(s.workers.get(w))),
  }

  /**
   * The wakeup connection is subscribed: after `listen()`, or after a
   * reconnect, when node-redis emits `ready` (after it subscribed again).
   * `onReady()`: `listening = true`, and `onJobsChanged()`.
   */
  action listenUp(w: int): bool = all {
    s.workers.get(w).alive,
    s.workers.get(w).sub == "connecting",
    s' = setWorker(s, w, onJobsChanged({ ...s.workers.get(w), sub: "up", listening: true })),
  }

  /** The connection breaks, and nobody knows yet. A fault. */
  action listenLost(w: int): bool = all {
    s.workers.get(w).alive,
    s.workers.get(w).sub == "up",
    s.faults < s.bounds.maxFaults,
    s' = { ...setWorker(s, w, { ...s.workers.get(w), sub: "lost" }), faults: s.faults + 1 },
  }

  /**
   * The connection emits `error`: `listening = false`, and node-redis
   * reconnects. From up, a fault. From lost, how it is found out.
   */
  action listenFails(w: int): bool = {
    val wk = s.workers.get(w)
    all {
      wk.alive,
      wk.sub == "up" or wk.sub == "lost",
      wk.sub == "up" implies s.faults < s.bounds.maxFaults,
      s' = {
        ...setWorker(s, w, listenFailed(wk)),
        faults: if (wk.sub == "up") s.faults + 1 else s.faults,
      },
    }
  }

  /** The process of worker `w` dies. Its jobs keep their leases. */
  action crash(w: int): bool = all {
    s.workers.get(w).alive,
    s.faults < s.bounds.maxFaults,
    s' = {
      ...dropRuns(setWorker(s, w, { ...s.workers.get(w), alive: false }), s.runs.keys().filter(id => s.runs.get(id).worker == w)),
      faults: s.faults + 1,
    },
  }

  /** A new worker process starts: `start()`. */
  action restart(w: int): bool = all {
    not(s.workers.get(w).alive),
    s' = setWorker(s, w, startedWorker),
  }

  // ---------------------------------------------------------------------
  // Steps
  // ---------------------------------------------------------------------

  action enqueueSteps = {
    nondet keyed = Set(false, true).oneOf()
    nondet scheduled = Set(false, true).oneOf()
    enqueue(keyed, scheduled)
  }

  /**
   * Only calls that find a failed job. One that finds none does nothing:
   * it would only make more states for the model checker. The script of a
   * call that started can find none, when another call retried them.
   */
  action adminSteps = any {
    all {
      s.failed.size() > 0,
      nondet target = s.failed.map(raw => if (isKeyed(s, raw)) KEY_ID else jobOf(raw)).union(Set(ALL)).oneOf()
      any { retryScan(target), deleteFailed },
    },
    all { s.retryScans.keys().size() > 0, nondet call = s.retryScans.keys().oneOf() retryApply(call) },
  }


  action timeSteps = all {
    pending(s).size() > 0,
    nondet raw = pending(s).oneOf()
    any { becomesDue(raw), leaseEnds(raw) },
  }

  action workerSteps = {
    nondet w = s.workers.keys().oneOf()
    nondet outcome = OUTCOMES.oneOf()
    any {
      claimStep(w, outcome),
      timerFires(w),
      listenUp(w),
      listenLost(w),
      listenFails(w),
      crash(w),
      restart(w),
    }
  }

  action runSteps = all {
    s.runs.keys().size() > 0,
    nondet id = s.runs.keys().oneOf()
    nondet result = JOB_RESULTS.oneOf()
    nondet outcome = OUTCOMES.oneOf()
    any { heartbeat(id), jobReturns(id, result), finishStep(id, outcome) },
  }

  action step = any { enqueueSteps, adminSteps, publish, timeSteps, workerSteps, runSteps }

  // ---------------------------------------------------------------------
  // Fairness, for the liveness property
  // ---------------------------------------------------------------------

  /**
   * The timer of `wait()` fires in time: it polls, or a job it waits for
   * is due, or its lease ended. Not the `idleMs` timer.
   */
  action timerFiresInTime(w: int): bool = all {
    val wk = s.workers.get(w)
    wk.timer == "poll" or wk.knownDue.exists(raw => claimable(s).contains(raw)),
    timerFires(w),
  }

  /** A lease that nobody renews ends. */
  action leaseEndsUnrenewed(raw: int): bool = all { not(heldByLiveRun(s, raw)), leaseEnds(raw) }

  /** A connection that broke without a sign is found out. */
  action listenLostFound(w: int): bool = all { s.workers.get(w).sub == "lost", listenFails(w) }

  action workerProgress(w: int): bool = all {
    s.workers.keys().contains(w),
    any {
      claimStep(w, "ok"),
      timerFiresInTime(w),
      listenLostFound(w),
      restart(w),
    },
  }

  action runProgress = all {
    s.runs.keys().size() > 0,
    nondet id = s.runs.keys().oneOf()
    nondet result = JOB_RESULTS.oneOf()
    any { jobReturns(id, result), finishStep(id, "ok") },
  }

  action timeProgress = all {
    pending(s).size() > 0,
    nondet raw = pending(s).oneOf()
    any { becomesDue(raw), leaseEndsUnrenewed(raw) },
  }

  /**
   * What happens when it can: each worker goes on (there are at most 2),
   * a broken connection is found out (but it does not have to work again),
   * PUBLISH runs, jobs end, and time passes. Not faults, `enqueue()` or the
   * admin methods, and not the `idleMs` timer.
   */
  temporal fairness = and {
    weakFair(workerProgress(0), s),
    weakFair(workerProgress(1), s),
    weakFair(publish, s),
    weakFair(runProgress, s),
    weakFair(timeProgress, s),
  }

  // ---------------------------------------------------------------------
  // Properties
  // ---------------------------------------------------------------------

  /**
   * Liveness: every job that is added ends up done, failed, or deleted,
   * without the `idleMs` timer.
   */
  temporal jobsEnd = fairness implies eventually(always(pending(s) == Set()))

  pure def inStore(s: State): Set[int] = pending(s).union(s.failed)

  /**
   * At least once, no lost jobs: every job that was added waits, runs, is
   * done, or is failed, in one place, or was deleted while it was failed.
   */
  val noLostJobs = s.jobs.keys().forall(j => {
    val info = s.jobs.get(j)
    val places = inStore(s).filter(raw => jobOf(raw) == j).size()
    places + (if (info.done) 1 else 0) + (if (info.removed) 1 else 0) == 1
  })

  /** Only a permanent error or the last attempt ends retries. */
  val failedWhenFinal =
    inStore(s).forall(raw =>
      s.failed.contains(raw) iff (s.jobs.get(jobOf(raw)).permanent or attemptOf(raw) == s.bounds.maxRetries + 1)
    )

  /** `attempt` only counts runs that failed. */
  val attemptsCountFailedRuns =
    inStore(s).forall(raw => attemptOf(raw) <= s.jobs.get(jobOf(raw)).failedRuns)

  /**
   * Lease fencing: only the run that holds the lease renews, ends or fails
   * the job. Another one, whose lease ended and another worker took it, can
   * not.
   */
  val leaseFencing = not(s.fenceViolated)

  /** Keys: at most one job with the key waits or runs. */
  val keyExclusivity = pending(s).filter(raw => isKeyed(s, raw)).size() <= 1

  /**
   * The key is held while a job with it waits or runs, and free otherwise:
   * never leaked, so a later job with the key is added.
   */
  val keyHeldWhileActive = s.keyHeld iff pending(s).exists(raw => isKeyed(s, raw))

  /** The lock hash only has jobs that are in the processing set. */
  val locksOnlyForProcessing = s.locks.keys().subseteq(s.processing)

  /**
   * No missed wakeups: a job that waits is found without waiting for the
   * `idleMs` timer. Some worker is in its loop, at work, will hear about
   * the job, polls, or has a timer for when the job is due or its lease
   * ends. Or a run renews the lease. See `covers()` in common.qnt.
   */
  val noMissedWakeup = pending(s).forall(raw =>
    heldByLiveRun(s, raw) or s.workers.keys().exists(w => {
      val wk = s.workers.get(w)
      covers(wk, raw, s.bounds.concurrency) or (s.publishes > 0 and wk.alive and wk.sub == "up")
    })
  )

  val allInvariants = and {
    noLostJobs,
    failedWhenFinal,
    attemptsCountFailedRuns,
    leaseFencing,
    keyExclusivity,
    keyHeldWhileActive,
    locksOnlyForProcessing,
    noMissedWakeup,
  }
}
