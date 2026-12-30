// -*- mode: Bluespec; -*-
/**
 * Runs of the real code, checked against the model of `RedisJobBackend`. A
 * test with JOBS_TRACE_DIR set writes each step of every backend and its
 * workers (see `redisJobsTraceChannel` in redis-jobs.ts), and
 * check-redis-traces.ts turns each backend in each test into a run of the
 * steps below. Each step must be one the model can take, and the workers of
 * the code before each step must be in the state of the model.
 *
 * The code only knows what its commands returned, not all the keys. So the
 * steps check that: whether `enqueue()` added the job, which job a claim
 * took, and whether a heartbeat or a finish held the lock. The steps name a
 * job by its number: the payload is the one of the job that waits, runs or
 * failed.
 *
 * See README.md.
 */
module redis_jobs_traces {
  import common.* from "./common"
  import redis_jobs.* from "./redis_jobs"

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
   * The workers that run, or whose loop has not ended. check-redis-traces.ts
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

  /** Prints the state of the model. check-redis-traces.ts uses it on a failure. */
  val printModel: bool = q::debug("model", s) == s

  /**
   * The workers 0 to `workers - 1`, not started (at least one). A test can
   * do more than the bounds of the model checker.
   */
  action stepInit(workers: int, jobs: int, retries: int, concurrency: int): bool = {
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
    val st = initialState(bounds)
    s' = { ...st, workers: st.workers.keys().mapBy(_ => { ...startedWorker, alive: false }) }
  }

  /** The payloads of the jobs in `jobs` that wait, run, or failed. */
  pure def payloads(st: State, jobs: Set[int]): Set[int] =
    inStore(st).filter(raw => jobs.contains(jobOf(raw)))

  // The steps (`RedisJobsTraceStep`), one by one

  /**
   * `enqueue()`, and whether it added the job: not when a job with the key
   * waits or runs.
   */
  action stepEnqueue(keyed: bool, scheduled: bool, added: bool): bool = all {
    added == not(keyed and s.keyHeld),
    enqueue(keyed, scheduled),
  }

  /**
   * A PUBLISH returned: the wakeup is on its way to the workers that
   * listen. The model runs it, and wakes the workers, in one step
   * (`publish`). Here, the wakeup reaches each worker in a step of its own,
   * which can also come before the PUBLISH returns. A PUBLISH of jobs of
   * another test is not on its way in the model.
   */
  action stepPublish: bool = s' = {
    ...s,
    publishes: if (s.publishes > 0) s.publishes - 1 else 0,
    workers: s.workers.keys().mapBy(w => notify(s.workers.get(w))),
  }

  /**
   * The script of `retry()`, with the failed jobs of the trace in `jobs`,
   * and how many it moved. That count can have jobs of other tests too.
   */
  action stepRetry(jobs: Set[int], moved: int): bool = {
    val r = retryScript(s, s.failed.filter(raw => jobs.contains(jobOf(raw))))
    all {
      r.moved <= moved,
      s' = if (r.moved > 0) { ...r.st, publishes: r.st.publishes + 1 } else r.st,
    }
  }

  /** `deleteFailedJobs()`, without `before`. */
  action stepDeleteFailed(count: int): bool = all { s.failed.size() <= count, deleteFailed }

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
   * that runs still returns, and the runs go on. Again, or before
   * `start()`, it does nothing.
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

  /** A turn of the loop at `concurrency`: it waits for a job to end. */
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
   * The time for `raw` to be claimed: it is due, or its lease ended
   * (`becomesDue`, `leaseEnds`). The code does not see time pass, so it
   * passes when a claim takes the job. A lease only ends when the clocks
   * say so (`leaseOver`): otherwise the job can not be claimed.
   */
  pure def makeClaimable(st: State, raw: int, leaseOver: bool): State =
    if (st.scheduled.contains(raw)) { ...st, dueScheduled: st.dueScheduled.union(Set(raw)) }
    else if (leaseOver and st.processing.contains(raw) and not(st.leaseEnded.contains(raw))) {
      ...st,
      leaseEnded: st.leaseEnded.union(Set(raw)),
      faults: if (heldByLiveRun(st, raw)) st.faults + 1 else st.faults,
    }
    else st

  /**
   * The claim took a job with a number in `jobs` (the ones with its id),
   * that failed `attempts` times. It must be one the claim can take.
   * `leaseOver`: the lease that a run of the trace took last on the job had
   * ended, by the clocks, or there was none. A stopped worker still runs it.
   */
  action stepClaimedJob(w: int, jobs: Set[int], attempts: int, leaseOver: bool): bool = {
    val wk = s.workers.get(w)
    val raws = pending(s).filter(raw => jobs.contains(jobOf(raw)))
    val raw = raws.fold(-1, (_, r) => r)
    val s1 = makeClaimable(s, raw, leaseOver)
    val lock = newLockId(s1)
    val id = firstFree(s1.runs.keys())
    val s2 = claimScript(s1, Set(raw), lock, id)
    all {
      wk.alive,
      wk.pc == "loop" or wk.pc == STOPPED,
      wk.inFlight < s.bounds.concurrency,
      raws.size() == 1,
      claimable(s1).contains(raw),
      attemptOf(raw) == attempts,
      s' = {
        ...setWorker(s2, w, { ...wk, inFlight: wk.inFlight + 1 }),
        runs: s2.runs.put(id, { worker: w, raw: raw, lock: lock, result: "running" }),
      },
    }
  }

  /**
   * The claim took no job. Then `wait(ms)`, unless jobs changed. `now`: a
   * job is due now, so the timer fires at once: it waits for any job. The
   * model does not check that the ready set is empty: Redis runs the
   * commands in the order they were sent, but two replies that come
   * together can reach the trace in the other order. `noMissedWakeup`
   * checks that the job is found.
   */
  action stepClaimedNone(w: int, sleeps: bool, now: bool): bool = {
    val wk = s.workers.get(w)
    val s1 = claimScript(s, Set(), -1, -1)
    all {
      wk.alive,
      wk.pc == "loop" or wk.pc == STOPPED,
      wk.inFlight < s.bounds.concurrency,
      (wk.pc == "loop" and not(sleeps)) implies wk.jobsChanged,
      s' =
        if (wk.pc == STOPPED or not(sleeps)) s1
        else setWorker(s1, w, sleep(wk, if (wk.listening) "idle" else "poll", if (now) pending(s1) else s1.scheduled.union(s1.processing))),
    }
  }

  /**
   * The claim failed, and it waits `pollMs` (`claimStep` with error or
   * lostReply). `jobsChanged` stays: a wakeup while the claim ran does not
   * end the wait, but the timer polls.
   */
  action stepLoopFails(w: int): bool = {
    val wk = s.workers.get(w)
    all {
      wk.alive,
      wk.pc == "loop" or wk.pc == STOPPED,
      s' = if (wk.pc == STOPPED) s else setWorker(s, w, sleep(wk, "poll", Set())),
    }
  }

  action stepTimerFires(w: int): bool = timerFires(w)

  /**
   * A wakeup reaches the worker: `onJobsChanged()`. It can come before the
   * PUBLISH returns, so it does not have to be on its way in the model. One
   * more wakeup does not break a property.
   */
  action stepDeliver(w: int): bool = {
    val wk = s.workers.get(w)
    all { wk.alive, s' = setWorker(s, w, onJobsChanged({ ...wk, inbox: false })) }
  }

  /**
   * `onReady()`: subscribed, or subscribed again after a reconnect. A
   * `ready` without an `error` before it is not a step of the model.
   */
  action stepListenUp(w: int): bool = {
    val wk = s.workers.get(w)
    if (wk.alive and wk.sub == "connecting") listenUp(w)
    else all { wk.alive, s' = setWorker(s, w, onJobsChanged({ ...wk, sub: "up", listening: true })) }
  }

  /**
   * The connection emits `error`. Before it listened, nothing changes: in
   * the model, SUBSCRIBE is connecting until it works.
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
   * The heartbeat returned. One that renewed must hold the lock. One that
   * did not changes what the model says it does.
   */
  action stepHeartbeat(id: int, renewed: bool): bool = {
    val rn = s.runs.get(id)
    val renews = lockOf(s, rn.raw) == rn.lock and s.processing.contains(rn.raw)
    all { renewed == renews, heartbeat(id) }
  }

  /**
   * The finish script returned, and whether it ended the job: only while
   * the run held the lock. After an error, the model says it did not run.
   */
  action stepFinish(id: int, outcome: str, applied: bool): bool = {
    val rn = s.runs.get(id)
    all {
      applied == (outcome == "ok" and lockOf(s, rn.raw) == rn.lock and s.processing.contains(rn.raw)),
      finishStep(id, outcome),
    }
  }
}
