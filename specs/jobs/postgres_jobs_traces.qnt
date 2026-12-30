// -*- mode: Bluespec; -*-
/**
 * Runs of the real code, checked against the model of `PostgresJobBackend`.
 * A test with JOBS_TRACE_DIR set writes each step of every backend and its
 * workers (see `postgresJobsTraceChannel` in postgres-jobs.ts), and
 * check-postgres-traces.ts turns each backend in each test into a run of
 * the steps below. Each step must be one the model can take, and the
 * workers of the code before each step must be in the state of the model.
 *
 * The code only knows what its statements returned, not the whole table.
 * So the steps check that: whether `enqueue()` added the job, which jobs a
 * claim took, and whether a heartbeat or the end of a run held the lease.
 *
 * See README.md.
 */
module postgres_jobs_traces {
  import common.* from "./common"
  import postgres_jobs.* from "./postgres_jobs"

  /** A worker of the code before a step (`JobWorkerTraceState`). */
  type CodeWorker = {
    running: bool,
    phase: str,
    timer: str,
    jobsChanged: bool,
    listening: bool,
    inFlight: int,
  }

  /**
   * The workers that run, or whose loop has not ended. check-postgres-traces.ts
   * numbers them in the order they start.
   */
  type CodeState = { workers: int -> CodeWorker }

  /** A worker that `stop()` stopped. Its runs go on. */
  pure val STOPPED = "stopped"

  pure def workerAgrees(wk: Worker, c: CodeWorker): bool =
    if (not(c.running)) and { wk.alive, wk.pc == STOPPED, wk.inFlight == c.inFlight }
    else and {
      wk.alive,
      wk.pc == c.phase,
      wk.timer == c.timer,
      wk.jobsChanged == c.jobsChanged,
      wk.listening == c.listening,
      wk.inFlight == c.inFlight,
    }

  /** The model is in the same state as the code. */
  pure def agrees(st: State, c: CodeState): bool = and {
    c.workers.keys().subseteq(st.workers.keys()),
    st.workers.keys().forall(w => {
      val wk = st.workers.get(w)
      if (c.workers.keys().contains(w)) workerAgrees(wk, c.workers.get(w))
      // Not started, or stopped, and its runs ended
      else not(wk.alive) or (wk.pc == STOPPED and wk.inFlight == 0)
    }),
  }

  /**
   * The model agrees with the code, and every property holds. A step that
   * changes nothing, so a failed check is on a line of its own.
   */
  action stepCheck(c: CodeState): bool = all { agrees(s, c), allInvariants, s' = s }

  /** Prints the state of the model. check-postgres-traces.ts uses it on a failure. */
  val printModel: bool = q::debug("model", s) == s

  /**
   * The workers 0 to `workers - 1`, not started (at least one), and the
   * rows of the jobs. A test can do more than the bounds of the model
   * checker.
   */
  action stepInit(workers: int, rows: Set[int], jobs: int, retries: int, concurrency: int): bool = {
    val bounds = {
      // At least one, that never starts, so a job that waits is covered
      workers: 0.to(if (workers > 0) workers - 1 else 0),
      concurrency: concurrency,
      maxJobs: jobs,
      maxRetries: retries,
      maxFaults: 1000,
      maxAdmin: 1000,
      listening: false,
    }
    val st = initialStateWithRows(bounds, rows)
    s' = { ...st, workers: st.workers.keys().mapBy(_ => { ...startedWorker, alive: false }) }
  }

  // The steps (`PostgresJobsTraceStep`), one by one

  /**
   * `enqueue()`, and whether it added the job: not when a job with the key
   * waits or runs.
   */
  action stepEnqueue(keyed: bool, scheduled: bool, added: bool): bool = all {
    added == not(isPending(row(s, rowIdOf(keyed, s.enqueues)))),
    enqueue(keyed, scheduled),
  }

  /**
   * `retryFailedJob()` (`exact`: the count is the one of the model) or
   * `retryFailedJobs()`, of the jobs of the trace in `rows`. The count of
   * the code can have jobs of other tests too.
   */
  action stepRetry(rows: Set[int], count: int, exact: bool): bool = {
    val r = retryRows(s, rows)
    all {
      if (exact) r.count == count else r.count <= count,
      s' = r.st,
    }
  }

  /** `deleteFailedJobs()`, without `before`. */
  action stepDeleteFailed(count: int): bool = all {
    rowIds(s).filter(r => row(s, r).present and row(s, r).failed).size() <= count,
    deleteFailed,
  }

  /** `start()`: of a worker that never ran, or that stopped, and whose runs ended. */
  action stepStart(w: int): bool = {
    val wk = s.workers.get(w)
    all {
      not(wk.alive) or (wk.pc == STOPPED and wk.inFlight == 0),
      // `jobsChanged` stays: the loop sets it to false
      s' = setWorker(s, w, { ...startedWorker, jobsChanged: wk.jobsChanged }),
    }
  }

  /**
   * `stop()`: it stops listening, and `wake()`. The loop ends, but a claim
   * or `nextDueMs()` that runs still returns, and the runs go on. Again, or
   * before `start()`, it does nothing.
   */
  action stepStop(w: int): bool = {
    val wk = s.workers.get(w)
    if (not(wk.alive) or wk.pc == STOPPED) s' = s
    else s' = setWorker(s, w, {
      ...wk,
      pc: STOPPED,
      sub: "connecting",
      listening: false,
      inbox: false,
      timer: "none",
      knownDue: Set(),
    })
  }

  /** A turn of the loop at `concurrency`: it waits `idleMs`. */
  action stepFull(w: int): bool = all {
    s.workers.get(w).inFlight >= s.bounds.concurrency,
    claimStep(w, "ok"),
  }

  /**
   * `jobsChanged = false`, and the claim is sent. The model does both in
   * `claimStep`. The code sets `jobsChanged` before the claim, so a wakeup
   * while it runs is not lost: the trace has the two steps.
   */
  action stepClaimStart(w: int): bool = {
    val wk = s.workers.get(w)
    all {
      wk.alive,
      wk.pc == "loop",
      wk.inFlight < s.bounds.concurrency,
      s' = setWorker(s, w, { ...wk, jobsChanged: false }),
    }
  }

  /**
   * The time for row `r` to be claimed: it is due, or its lease ended
   * (`becomesDue`, `leaseEnds`). The code does not see time pass, so it
   * passes when a claim takes the row. A lease only ends when the clocks
   * say so (`leaseOver`): otherwise the row can not be claimed.
   */
  pure def makeClaimable(st: State, r: int, leaseOver: bool): State = {
    val x = row(st, r)
    if (not(isPending(x))) st
    else if (x.lockedBy == -1) setRow(st, r, { ...x, due: true })
    else if (x.leaseEnded or not(leaseOver)) st
    else {
      ...setRow(st, r, { ...x, leaseEnded: true }),
      faults: if (heldByLiveRun(st, r)) st.faults + 1 else st.faults,
    }
  }

  /**
   * The claim returned the rows in `claimed`, in this order, with their
   * `attempts`. Each must be one the claim can take. `leaseOver`: the lease
   * that a run of the trace took last on the row had ended, by the clocks,
   * or there was none. `limit`: the limit of the claim, from before it was
   * sent: a run can end while it runs. A stopped worker still runs the jobs.
   */
  action stepClaimed(
    w: int,
    limit: int,
    claimed: List[{ row: int, attempts: int, leaseOver: bool }],
  ): bool = {
    val wk = s.workers.get(w)
    val rows = claimed.foldl(Set(), (acc, c) => acc.union(Set(c.row)))
    val s1 = claimed.foldl(s, (acc, c) => makeClaimable(acc, c.row, c.leaseOver))
    val lock = newLockId(s1)
    val s2 = claimed.foldl(s1, (acc, c) => takeRow(acc, w, c.row, lock))
    val wk2 = s2.workers.get(w)
    all {
      wk.alive,
      wk.pc == "loop" or wk.pc == STOPPED,
      claimed.length() <= limit,
      rows.size() == claimed.length(),
      wk.inFlight + claimed.length() <= s.bounds.concurrency,
      claimed.foldl(true, (ok, c) => ok and isClaimable(row(s1, c.row)) and row(s1, c.row).attempts == c.attempts),
      s' = setWorker(s2, w, {
        ...wk2,
        inFlight: wk2.inFlight + claimed.length(),
        pc: if (wk.pc == STOPPED) STOPPED else if (claimed.length() == limit) "loop" else "nextDue",
      }),
    }
  }

  /** The rows of jobs that wait or run. */
  pure def pendingRows(st: State): Set[int] = rowIds(st).filter(r => isPending(row(st, r)))

  /**
   * `nextDueMs()` returned. When jobs changed, the loop goes on. Otherwise
   * `wait(ms)`: until the next job is due, a lease ends, or the timer.
   * `now`: a job is due now, so the timer fires at once: it waits for any
   * job. The model does not check that no job can be claimed, as the code
   * can miss a job that is added while `nextDueMs()` runs: the wakeup comes
   * after it, and `noMissedWakeup` checks that it does.
   */
  action stepNextDue(w: int, sleeps: bool, now: bool): bool = {
    val wk = s.workers.get(w)
    all {
      wk.alive,
      wk.pc == "nextDue" or wk.pc == STOPPED,
      (wk.pc == "nextDue" and not(sleeps)) implies wk.jobsChanged,
      now implies pendingRows(s).size() > 0,
      s' =
        if (wk.pc == STOPPED) s
        else if (not(sleeps)) setWorker(s, w, { ...wk, pc: "loop" })
        else setWorker(s, w, sleep(wk, if (wk.listening) "idle" else "poll", if (now) pendingRows(s) else notYetDue(s))),
    }
  }

  /**
   * The claim, or `nextDueMs()`, failed: `jobsChanged = false`, and it
   * waits `pollMs`. In the model only the claim fails (`claimStep` with
   * error or lostReply).
   */
  action stepLoopFails(w: int): bool = {
    val wk = s.workers.get(w)
    all {
      wk.alive,
      wk.pc == "loop" or wk.pc == "nextDue" or wk.pc == STOPPED,
      s' =
        if (wk.pc == STOPPED) setWorker(s, w, { ...wk, jobsChanged: false })
        else setWorker(s, w, sleep({ ...wk, jobsChanged: false }, "poll", Set())),
    }
  }

  action stepTimerFires(w: int): bool = timerFires(w)

  /**
   * A NOTIFY reaches the worker: `onJobsChanged()`. It can come before the
   * statement that sent it returns, so it does not have to be on its way in
   * the model. One more wakeup does not break a property.
   */
  action stepDeliver(w: int): bool = {
    val wk = s.workers.get(w)
    all { wk.alive, s' = setWorker(s, w, onJobsChanged({ ...wk, inbox: false })) }
  }

  action stepListenUp(w: int): bool = listenUp(w)

  /**
   * `failed()`. Before it listened, nothing changes: in the model, LISTEN
   * is connecting until it works.
   */
  action stepListenFails(w: int): bool = {
    val wk = s.workers.get(w)
    if (wk.alive and wk.sub == "connecting") s' = s else listenFails(w)
  }

  action stepJobReturns(id: int, threw: bool, permanent: bool): bool = all {
    permanent implies threw,
    jobReturns(id, if (permanent) "permanent" else if (threw) "error" else "success"),
  }

  /**
   * The heartbeat returned. One that renewed must hold the lease. One that
   * did not may have run after a later step, so it changes nothing.
   */
  action stepHeartbeat(id: int, renewed: bool): bool = {
    val rn = s.runs.get(id)
    val x = row(s, rn.row)
    if (renewed) all { x.present, x.lockedBy == rn.lock, heartbeat(id) }
    else all { s.runs.keys().contains(id), s' = s }
  }

  /**
   * `succeed()` or `fail()` returned, and whether it changed the row: only
   * while the run held the lease. After an error, the model says it did
   * not run.
   */
  action stepFinish(id: int, outcome: str, applied: bool): bool = {
    val rn = s.runs.get(id)
    val x = row(s, rn.row)
    all {
      applied == (outcome == "ok" and x.present and x.lockedBy == rn.lock),
      finishStep(id, outcome),
    }
  }
}
