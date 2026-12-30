// -*- mode: Bluespec; -*-
/**
 * A model of `PostgresJobBackend` in `@devmoods/express-extras`
 * (packages/@devmoods/express-extras/src/postgres-jobs.ts): the jobs table,
 * workers with their loop, leases and heartbeats, `LISTEN` for wakeups, and
 * `retryFailedJob()`, `retryFailedJobs()` and `deleteFailedJobs()`.
 *
 * Each SQL statement is one step, as Postgres runs it on its own (the row
 * locks of `FOR UPDATE` and `ON CONFLICT` make them atomic for one job).
 * Time is not counted: a scheduled job becomes due, and a lease ends, in a
 * step of their own, at any time. A timer of a worker can fire at any time.
 *
 * See README.md for what is checked, and how to run it.
 */
module postgres_jobs {
  import common.* from "./common"

  // ---------------------------------------------------------------------
  // Types
  // ---------------------------------------------------------------------

  /**
   * A row of the jobs table. `lockedBy` is the lock id of the claim, -1 for
   * null. `due` is `run_at <= now()`, `leaseEnded` is
   * `locked_until <= now()`. `owner` is not in the table: the run that took
   * it with its claim, -1 when not locked, or NO_RUN.
   */
  type Row = {
    present: bool,
    job: int,
    due: bool,
    lockedBy: int,
    leaseEnded: bool,
    attempts: int,
    failed: bool,
    owner: int,
  }

  /** One run in `processJob()`. Its result is "running" until the job returns. */
  type Run = {
    worker: int,
    row: int,
    job: int,
    lock: int,
    /** `attempts` of the row when it was claimed */
    attempts: int,
    result: str,
  }

  type State = {
    bounds: Bounds,
    rows: int -> Row,
    workers: int -> Worker,
    runs: int -> Run,
    jobs: int -> JobInfo,
    enqueues: int,
    adminCalls: int,
    faults: int,
    fenceViolated: bool,
  }

  // ---------------------------------------------------------------------
  // Rows
  // ---------------------------------------------------------------------

  /** The id of the row of job `j`: the key, or an id of its own. */
  pure def rowIdOf(keyed: bool, j: int): int = if (keyed) KEY_ID else j

  pure val ROW_IDS = 0.to(MAX_JOBS - 1).union(Set(KEY_ID))

  /**
   * The rows of the table: ROW_IDS, or the jobs of a trace (see
   * postgres_jobs_traces.qnt).
   */
  pure def rowIds(s: State): Set[int] = s.rows.keys()

  pure val NO_ROW: Row = {
    present: false,
    job: -1,
    due: false,
    lockedBy: -1,
    leaseEnded: false,
    attempts: 0,
    failed: false,
    owner: -1,
  }

  pure def row(s: State, r: int): Row = s.rows.get(r)

  pure def setRow(s: State, r: int, x: Row): State = { ...s, rows: s.rows.set(r, x) }

  /** A job that waits, or runs: not done, failed or deleted. */
  pure def isPending(x: Row): bool = x.present and not(x.failed)

  /** What `claim()` takes: due, and not locked or its lease ended. */
  pure def isClaimable(x: Row): bool =
    isPending(x) and x.due and (x.lockedBy == -1 or x.leaseEnded)

  pure def claimable(s: State): Set[int] = rowIds(s).filter(r => isClaimable(row(s, r)))

  /**
   * What `nextDueMs()` finds: jobs that wait for `run_at`, and leases that
   * have not ended.
   */
  pure def notYetDue(s: State): Set[int] = rowIds(s).filter(r => {
    val x = row(s, r)
    isPending(x) and (if (x.lockedBy == -1) not(x.due) else not(x.leaseEnded))
  })

  /**
   * A run holds the lease: it renews it, or it ends the job right after
   * the last heartbeat. Its lease only ends when the worker stalls.
   */
  pure def heldByLiveRun(s: State, r: int): bool = {
    val x = row(s, r)
    x.lockedBy != -1 and not(x.leaseEnded) and s.runs.keys().exists(id => {
      val rn = s.runs.get(id)
      rn.row == r and rn.lock == x.lockedBy
        and s.workers.get(rn.worker).alive
    })
  }

  // ---------------------------------------------------------------------
  // Wakeups
  // ---------------------------------------------------------------------

  /** `pg_notify()` when a transaction commits: to every worker that listens. */
  pure def notifyAll(s: State): State =
    { ...s, workers: s.workers.keys().mapBy(w => notify(s.workers.get(w))) }

  /** The due time of row `r` changes: no timer waits for it. */
  pure def forgetDue(s: State, r: int): State =
    { ...s, workers: s.workers.keys().mapBy(w => forget(s.workers.get(w), r)) }

  // ---------------------------------------------------------------------
  // State and initial state
  // ---------------------------------------------------------------------

  var s: State

  pure def initialState(bounds: Bounds): State = initialStateWithRows(bounds, ROW_IDS)

  pure def initialStateWithRows(bounds: Bounds, rowIds: Set[int]): State = {
    bounds: bounds,
    rows: rowIds.mapBy(_ => NO_ROW),
    workers: bounds.workers.mapBy(_ => if (bounds.listening) listeningWorker else startedWorker),
    runs: Map(),
    jobs: Map(),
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

  /**
   * `enqueue()`, with or without a key, due now or scheduled. With a key, it
   * deletes a failed job with the same id, and adds nothing when one waits
   * or runs. The NOTIFY is sent on commit, when a row was added.
   */
  action enqueue(keyed: bool, scheduled: bool): bool = all {
    s.enqueues < s.bounds.maxJobs,
    val j = s.enqueues
    val r = rowIdOf(keyed, j)
    val old = row(s, r)
    val s1 = { ...s, enqueues: j + 1 }
    if (old.present and not(old.failed))
      s' = s1
    else {
      val s2 =
        if (old.present)
          { ...s1, jobs: s1.jobs.set(old.job, { ...s1.jobs.get(old.job), removed: true }) }
        else s1
      val s3 = setRow(s2, r, { ...NO_ROW, present: true, job: j, due: not(scheduled) })
      s' = notifyAll(forgetDue({ ...s3, jobs: s3.jobs.put(j, newJob(keyed)) }, r))
    },
  }

  /**
   * `retryFailedJob(id)` (one row) or `retryFailedJobs()` (all rows), in
   * one transaction that notifies when it retried any.
   */
  action retryFailed(target: int): bool = all {
    s.adminCalls < s.bounds.maxAdmin,
    s' = retryRows(s, rowIds(s).filter(r => target == ALL or target == r)).st,
  }

  /**
   * The UPDATE of `retry()`, of the failed rows in `targets`, and the NOTIFY
   * when it retried any. `count`: how many it retried.
   */
  pure def retryRows(s: State, targets: Set[int]): { st: State, count: int } = {
    val retried = targets.filter(r => row(s, r).present and row(s, r).failed)
    val s1 = retried.fold({ ...s, adminCalls: s.adminCalls + 1 }, (acc, r) => {
      val x = row(acc, r)
      val acc1 = setRow(acc, r, { ...x, failed: false, attempts: 0, due: true })
      { ...acc1, jobs: acc1.jobs.set(x.job, { ...acc1.jobs.get(x.job), failedRuns: 0, permanent: false }) }
    })
    { st: if (retried.size() > 0) notifyAll(s1) else s1, count: retried.size() }
  }

  /** `deleteFailedJobs()`: all failed rows. */
  action deleteFailed: bool = all {
    s.adminCalls < s.bounds.maxAdmin,
    val deleted = rowIds(s).filter(r => row(s, r).present and row(s, r).failed)
    s' = deleted.fold({ ...s, adminCalls: s.adminCalls + 1 }, (acc, r) => {
      val x = row(acc, r)
      val acc1 = setRow(acc, r, NO_ROW)
      { ...acc1, jobs: acc1.jobs.set(x.job, { ...acc1.jobs.get(x.job), removed: true }) }
    }),
  }

  // ---------------------------------------------------------------------
  // Time
  // ---------------------------------------------------------------------

  /** A scheduled job, or one that waits to retry, becomes due. */
  action becomesDue(r: int): bool = all {
    isPending(row(s, r)),
    row(s, r).lockedBy == -1,
    not(row(s, r).due),
    s' = setRow(s, r, { ...row(s, r), due: true }),
  }

  /**
   * The lease of row `r` ends. While a run still renews it, only when the
   * worker stalls for longer than `leaseMs`: a fault.
   */
  action leaseEnds(r: int): bool = all {
    isPending(row(s, r)),
    row(s, r).lockedBy != -1,
    not(row(s, r).leaseEnded),
    val stall = heldByLiveRun(s, r)
    all {
      stall implies s.faults < s.bounds.maxFaults,
      s' = {
        ...setRow(s, r, { ...row(s, r), leaseEnded: true }),
        faults: if (stall) s.faults + 1 else s.faults,
      },
    },
  }

  // ---------------------------------------------------------------------
  // The worker loop: work() in createWorker()
  // ---------------------------------------------------------------------

  /**
   * One turn of the loop: `jobsChanged = false`, then `claim()` with
   * `limit = concurrency - inFlight.size`. `outcome` is ok, error (the claim
   * failed) or lostReply (it ran, but the worker got an error).
   */
  action claimStep(w: int, outcome: str): bool = {
    val wk = s.workers.get(w)
    all {
      wk.alive,
      wk.pc == "loop",
      outcome != "ok" implies s.faults < s.bounds.maxFaults,
      val faults = if (outcome == "ok") s.faults else s.faults + 1
      if (wk.inFlight >= s.bounds.concurrency)
        // Waits for a job to end, or idleMs
        s' = setWorker(s, w, sleep({ ...wk, jobsChanged: false }, "idle", Set()))
      else if (outcome == "error")
        s' = { ...setWorker(s, w, sleep({ ...wk, jobsChanged: false }, "poll", Set())), faults: faults }
      else {
        val limit = s.bounds.concurrency - wk.inFlight
        val free = claimable(s)
        val n = if (free.size() < limit) free.size() else limit
        nondet picked = free.powerset().filter(p => p.size() == n).oneOf()
        val lock = newLockId(s)
        val s1 = { ...s, faults: faults }
        if (outcome == "lostReply") {
          // The rows are locked, but no job runs
          val s2 = picked.fold(s1, (acc, r) =>
            setRow(acc, r, { ...row(acc, r), lockedBy: lock, leaseEnded: false, owner: NO_RUN })
          )
          s' = setWorker(s2, w, sleep({ ...wk, jobsChanged: false }, "poll", Set()))
        }
        else {
          val s2 = picked.fold(s1, (acc, r) => takeRow(acc, w, r, lock))
          val wk1 = s2.workers.get(w)
          val wk2 = { ...wk1, inFlight: wk1.inFlight + n, jobsChanged: false }
          // All it asked for: it claims again at once
          s' = setWorker(s2, w, { ...wk2, pc: if (n == limit) "loop" else "nextDue" })
        }
      },
    }
  }

  /** The claim takes row `r` for worker `w`: a new run, with the next free id. */
  pure def takeRow(s: State, w: int, r: int, lock: int): State = {
    val id = firstFree(s.runs.keys())
    val x = row(s, r)
    val s1 = setRow(s, r, { ...x, lockedBy: lock, leaseEnded: false, owner: id })
    {
      ...s1,
      runs: s1.runs.put(id, { worker: w, row: r, job: x.job, lock: lock, attempts: x.attempts, result: "running" }),
    }
  }

  /**
   * `nextDueMs()`, then `wait(ms)` unless jobs changed. A due job (ms is 0)
   * means another turn.
   */
  action nextDueStep(w: int): bool = {
    val wk = s.workers.get(w)
    all {
      wk.alive,
      wk.pc == "nextDue",
      if (wk.jobsChanged or claimable(s).size() > 0)
        s' = setWorker(s, w, { ...wk, pc: "loop" })
      else
        s' = setWorker(s, w, sleep(wk, if (wk.listening) "idle" else "poll", notYetDue(s))),
    }
  }

  // ---------------------------------------------------------------------
  // A job that runs: processJob()
  // ---------------------------------------------------------------------

  /** The heartbeat: `renew()`, also one sent just before the job ended. */
  action heartbeat(id: int): bool = {
    val rn = s.runs.get(id)
    val x = row(s, rn.row)
    all {
      s.workers.get(rn.worker).alive,
      // WHERE id = $1 AND locked_by = $2
      if (x.present and x.lockedBy == rn.lock)
        s' = {
          ...setRow(s, rn.row, { ...x, leaseEnded: false }),
          fenceViolated: s.fenceViolated or x.owner != id,
        }
      else s' = s,
    }
  }

  /** The job function returns, or throws. */
  action jobReturns(id: int, result: str): bool = {
    val rn = s.runs.get(id)
    all {
      rn.result == "running",
      JOB_RESULTS.contains(result),
      s.workers.get(rn.worker).alive,
      val info = s.jobs.get(rn.job)
      s' = {
        ...s,
        runs: s.runs.set(id, { ...rn, result: result }),
        jobs: s.jobs.set(rn.job, { ...info, failedRuns: if (result == "success") info.failedRuns else info.failedRuns + 1 }),
      },
    }
  }

  /**
   * `succeed()` or `fail()`. `outcome` is ok, error (it did not run) or
   * lostReply (it ran, but the worker got an error). The worker logs an
   * error either way. Then the run ends, and wakes the loop.
   */
  action finishStep(id: int, outcome: str): bool = {
    val rn = s.runs.get(id)
    val x = row(s, rn.row)
    all {
      rn.result != "running",
      s.workers.get(rn.worker).alive,
      outcome != "ok" implies s.faults < s.bounds.maxFaults,
      val s0 = if (outcome == "ok") s else { ...s, faults: s.faults + 1 }
      // WHERE id = $1 AND locked_by = $2
      val applies = outcome != "error" and x.present and x.lockedBy == rn.lock
      val s1 =
        if (not(applies)) s0
        else if (rn.result == "success") {
          // succeed(): DELETE
          val s2 = setRow(s0, rn.row, NO_ROW)
          { ...s2, jobs: s2.jobs.set(rn.job, { ...s2.jobs.get(rn.job), done: true }) }
        }
        else {
          // fail(): a retry after a delay, or failed
          val failed = rn.result == "permanent" or rn.attempts + 1 > s.bounds.maxRetries
          val info = { ...s0.jobs.get(rn.job), permanent: rn.result == "permanent" }
          val t = { ...s0, jobs: s0.jobs.set(rn.job, info) }
          forgetDue(
            setRow(t, rn.row, { ...x, attempts: x.attempts + 1, failed: failed, due: failed, lockedBy: -1, leaseEnded: false, owner: -1 }),
            rn.row,
          )
        }
      val s3 = { ...s1, fenceViolated: s1.fenceViolated or (applies and x.owner != id) }
      s' = endRun(s3, id),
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
   * checker does not see states that only differ in old runs. A row they
   * held keeps its lock: no run holds it.
   */
  pure def dropRuns(s: State, ids: Set[int]): State = {
    ...s,
    runs: s.runs.keys().exclude(ids).mapBy(id => s.runs.get(id)),
    rows: rowIds(s).mapBy(r => {
      val x = row(s, r)
      if (ids.contains(x.owner)) { ...x, owner: NO_RUN } else x
    }),
  }

  /**
   * A lock id for a claim: `randomUUID()`, so not one that a row or a run
   * has. The smallest such number, so ids are used again.
   */
  pure def newLockId(s: State): int =
    firstFree(rowIds(s).map(r => row(s, r).lockedBy).union(s.runs.keys().map(id => s.runs.get(id).lock)))

  // ---------------------------------------------------------------------
  // Timers, wakeups, LISTEN, crashes
  // ---------------------------------------------------------------------

  pure def setWorker(s: State, w: int, wk: Worker): State =
    { ...s, workers: s.workers.set(w, wk) }

  /** The timer of `wait(ms)` fires. */
  action timerFires(w: int): bool = all {
    s.workers.get(w).alive,
    s.workers.get(w).pc == "sleep",
    s' = setWorker(s, w, wakeUp(s.workers.get(w))),
  }

  /** A NOTIFY reaches the worker: `onJobsChanged()`. */
  action deliver(w: int): bool = all {
    s.workers.get(w).alive,
    s.workers.get(w).inbox,
    s' = setWorker(s, w, onJobsChanged({ ...s.workers.get(w), inbox: false })),
  }

  /**
   * LISTEN works: after `subscribe()`, `listening = true`, then
   * `onJobsChanged()`.
   */
  action listenUp(w: int): bool = all {
    s.workers.get(w).alive,
    s.workers.get(w).sub == "connecting",
    s' = setWorker(s, w, onJobsChanged({ ...s.workers.get(w), sub: "up", listening: true })),
  }

  /** The LISTEN connection breaks, and nobody knows yet. A fault. */
  action listenLost(w: int): bool = all {
    s.workers.get(w).alive,
    s.workers.get(w).sub == "up",
    s.faults < s.bounds.maxFaults,
    s' = { ...setWorker(s, w, { ...s.workers.get(w), sub: "lost" }), faults: s.faults + 1 },
  }

  /**
   * `failed()`: the subscriber has an error. `listening = false`, and it
   * listens again later. From up, a fault. From lost, how it is found out.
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

  /**
   * Only calls that find a failed job. One that finds none does nothing:
   * it would only make more states for the model checker.
   */
  action adminSteps = {
    val failed = rowIds(s).filter(r => row(s, r).present and row(s, r).failed)
    all {
      failed.size() > 0,
      nondet r = failed.union(Set(ALL)).oneOf()
      any { retryFailed(r), deleteFailed },
    }
  }

  action timeSteps = {
    nondet r = rowIds(s).oneOf()
    any { becomesDue(r), leaseEnds(r) }
  }

  action workerSteps = {
    nondet w = s.workers.keys().oneOf()
    nondet outcome = OUTCOMES.oneOf()
    any {
      claimStep(w, outcome),
      nextDueStep(w),
      timerFires(w),
      deliver(w),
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

  action enqueueSteps = {
    nondet keyed = Set(false, true).oneOf()
    nondet scheduled = Set(false, true).oneOf()
    enqueue(keyed, scheduled)
  }

  action step = any { enqueueSteps, adminSteps, timeSteps, workerSteps, runSteps }

  // ---------------------------------------------------------------------
  // Fairness, for the liveness property
  // ---------------------------------------------------------------------

  /**
   * The timer of `wait()` fires in time: it polls, or a job it waits for
   * is due, or its lease ended. Not the `idleMs` timer.
   */
  action timerFiresInTime(w: int): bool = all {
    val wk = s.workers.get(w)
    wk.timer == "poll" or wk.knownDue.exists(r => isClaimable(row(s, r))),
    timerFires(w),
  }

  /** A lease that nobody renews ends. */
  action leaseEndsUnrenewed(r: int): bool = all { not(heldByLiveRun(s, r)), leaseEnds(r) }

  /** A connection that broke without a sign is found out. */
  action listenLostFound(w: int): bool = all { s.workers.get(w).sub == "lost", listenFails(w) }

  action workerProgress(w: int): bool = all {
    s.workers.keys().contains(w),
    any {
      claimStep(w, "ok"),
      nextDueStep(w),
      deliver(w),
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

  action timeProgress = {
    nondet r = rowIds(s).oneOf()
    any { becomesDue(r), leaseEndsUnrenewed(r) }
  }

  /**
   * What happens when it can: each worker goes on (there are at most 2),
   * a broken connection is found out (but it does not have to work again),
   * jobs end, and time passes. Not faults, `enqueue()` or the admin
   * methods, and not the `idleMs` timer.
   */
  temporal fairness = and {
    weakFair(workerProgress(0), s),
    weakFair(workerProgress(1), s),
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
  temporal jobsEnd = fairness implies eventually(always(rowIds(s).forall(r => not(isPending(row(s, r))))))

  /**
   * At least once, no lost jobs: every job that was added waits, runs, is
   * done, or is failed, in one row, or was deleted while it was failed.
   */
  val noLostJobs = s.jobs.keys().forall(j => {
    val info = s.jobs.get(j)
    val rows = rowIds(s).filter(r => row(s, r).present and row(s, r).job == j).size()
    rows + (if (info.done) 1 else 0) + (if (info.removed) 1 else 0) == 1
  })

  /** Only a permanent error or the last attempt ends retries. */
  val failedWhenFinal = rowIds(s).forall(r => {
    val x = row(s, r)
    x.present implies (x.failed iff (s.jobs.get(x.job).permanent or x.attempts == s.bounds.maxRetries + 1))
  })

  /** `attempts` only counts runs that failed. */
  val attemptsCountFailedRuns = rowIds(s).forall(r => {
    val x = row(s, r)
    x.present implies x.attempts <= s.jobs.get(x.job).failedRuns
  })

  /**
   * Lease fencing: only the run that holds the lease renews, ends or fails
   * the job. Another one, whose lease ended and another worker took it, can
   * not.
   */
  val leaseFencing = not(s.fenceViolated)

  /** Keys: at most one job with the key waits or runs. */
  val keyExclusivity =
    s.jobs.keys().filter(j => s.jobs.get(j).keyed and isActive(s, j)).size() <= 1

  /**
   * The key is held while a job with it waits or runs, and free otherwise:
   * `enqueue()` with the key adds a job if and only if none waits or runs.
   */
  val keyHeldWhileActive =
    isPending(row(s, KEY_ID)) iff s.jobs.keys().exists(j => s.jobs.get(j).keyed and isActive(s, j))

  pure def isActive(s: State, j: int): bool =
    rowIds(s).exists(r => row(s, r).job == j and isPending(row(s, r)))

  /**
   * No missed wakeups: a job that waits is found without waiting for the
   * `idleMs` timer. Some worker is in its loop, at work, will hear about
   * the job, polls, or has a timer for when the job is due or its lease
   * ends. Or a run renews the lease. See `covers()` in common.qnt.
   */
  val noMissedWakeup = rowIds(s).forall(r =>
    isPending(row(s, r)) implies (heldByLiveRun(s, r) or s.workers.keys().exists(w => covers(s.workers.get(w), r, s.bounds.concurrency)))
  )

  val allInvariants = and {
    noLostJobs,
    failedWhenFinal,
    attemptsCountFailedRuns,
    leaseFencing,
    keyExclusivity,
    keyHeldWhileActive,
    noMissedWakeup,
  }
}
