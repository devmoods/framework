// -*- mode: Bluespec; -*-
/**
 * What the models of `PostgresJobBackend` and `RedisJobBackend` share: the
 * bounds, the worker loop around the claims, and what a worker does when it
 * hears about jobs. The loops in postgres-jobs.ts and redis-jobs.ts do the
 * same things here.
 */
module common {
  // ---------------------------------------------------------------------
  // Bounds. Every run ends, so the model checker can check all of them.
  // ---------------------------------------------------------------------

  /**
   * The bounds of a check. They are in the state, set by `init`, so one
   * model can be checked with other bounds: see the init actions in the
   * models.
   */
  type Bounds = {
    /** Worker processes. */
    workers: Set[int],
    /** `concurrency` of each worker. */
    concurrency: int,
    /** `delay()` calls, with or without a key. At most MAX_JOBS. */
    maxJobs: int,
    /** Automatic retries per job after an ordinary error. */
    maxRetries: int,
    /**
     * Stalls longer than the lease, crashes, failed or lost replies, and
     * broken LISTEN or SUBSCRIBE connections.
     */
    maxFaults: int,
    /** `retryFailedJob()`, `retryFailedJobs()` and `deleteFailedJobs()` calls. */
    maxAdmin: int,
    /**
     * The workers have started, and listen. Otherwise they start at the
     * start. A worker that starts again after a crash always does.
     */
    listening: bool,
  }

  /** The most jobs of any bounds: the ids of jobs are 0 to MAX_JOBS - 1. */
  pure val MAX_JOBS = 3

  /** For random runs: 2 workers, and more of everything. */
  pure val SIMULATION_BOUNDS: Bounds =
    { workers: Set(0, 1), concurrency: 1, maxJobs: 3, maxRetries: 1, maxFaults: 2, maxAdmin: 2, listening: false }

  /** For random runs: 1 worker that runs 2 jobs at the same time. */
  pure val CONCURRENT_BOUNDS: Bounds =
    { workers: Set(0), concurrency: 2, maxJobs: 3, maxRetries: 1, maxFaults: 2, maxAdmin: 2, listening: false }

  /**
   * For TLC, which checks every state, so they are smaller, and the
   * workers listen when they start: 2 workers and 1 job, with 2 faults,
   * like both wakeup connections that fail.
   */
  pure val TLC_FAULT_BOUNDS: Bounds =
    { workers: Set(0, 1), concurrency: 1, maxJobs: 1, maxRetries: 1, maxFaults: 2, maxAdmin: 1, listening: true }

  /**
   * For TLC: 2 workers and 2 jobs, like 2 with the same key, or a retry and
   * a new job at the same time, without faults.
   */
  pure val TLC_JOB_BOUNDS: Bounds =
    { workers: Set(0, 1), concurrency: 1, maxJobs: 2, maxRetries: 1, maxFaults: 0, maxAdmin: 2, listening: true }

  /** The id of the jobs with the key. All have the same key. */
  pure val KEY_ID = 100
  /** `retryFailedJobs()`: every failed job. */
  pure val ALL = -1
  /**
   * The owner of a job whose lease no run holds: the worker lost the reply
   * of the claim, the run ended without a finish, or its worker died.
   */
  pure val NO_RUN = -2

  /**
   * How a command to the database ends: ok, error (it did not run), or
   * lostReply (it ran, but the worker got an error, like a timeout).
   */
  pure val OUTCOMES = Set("ok", "error", "lostReply")

  /** A return, an ordinary error, or PermanentJobError. */
  pure val JOB_RESULTS = Set("success", "error", "permanent")

  // ---------------------------------------------------------------------
  // Types
  // ---------------------------------------------------------------------

  /**
   * One worker from `createWorker()`.
   *
   * - `pc`: loop (looks for jobs), nextDue (Postgres: asks when the next job
   *   is due) or sleep (in `wait()`)
   * - `sub`: the LISTEN or SUBSCRIBE connection: connecting (also when it
   *   listens again later), up, or lost (broken, and nobody knows yet)
   * - `listening`: the variable in the code
   * - `inbox`: a NOTIFY is on its way to the worker (Postgres)
   * - `timer`: of `wait()`: idle (`idleMs`) or poll (`pollMs`)
   * - `knownDue`: the jobs the timer waits for: it fires when the first of
   *   them is due, or its lease ends
   */
  type Worker = {
    alive: bool,
    pc: str,
    jobsChanged: bool,
    sub: str,
    listening: bool,
    inbox: bool,
    timer: str,
    knownDue: Set[int],
    inFlight: int,
  }

  /** Only for the properties. */
  type JobInfo = {
    keyed: bool,
    /** Runs that threw, since the job was added or retried. */
    failedRuns: int,
    /** The last run whose finish held the lease threw PermanentJobError. */
    permanent: bool,
    /** It succeeded: the job is gone. */
    done: bool,
    /** It was failed, then deleted, or replaced by a job with the same key. */
    removed: bool,
  }

  pure def newJob(keyed: bool): JobInfo =
    { keyed: keyed, failedRuns: 0, permanent: false, done: false, removed: false }

  // ---------------------------------------------------------------------
  // The worker
  // ---------------------------------------------------------------------

  /** `start()`: `listen()`, and the loop. */
  pure val startedWorker: Worker = {
    alive: true,
    pc: "loop",
    jobsChanged: false,
    sub: "connecting",
    listening: false,
    inbox: false,
    timer: "none",
    knownDue: Set(),
    inFlight: 0,
  }

  /** A worker that started, and listens: after `onJobsChanged()`. */
  pure val listeningWorker: Worker =
    { ...startedWorker, sub: "up", listening: true, jobsChanged: true }

  /** `wait(ms)`. */
  pure def sleep(wk: Worker, timer: str, knownDue: Set[int]): Worker =
    { ...wk, pc: "sleep", timer: timer, knownDue: knownDue }

  /**
   * `wake()`, or the timer fires: `wait()` resolves. The timer is cleared,
   * so the model checker does not see states that only differ in an old
   * timer.
   */
  pure def wakeUp(wk: Worker): Worker =
    if (wk.pc == "sleep") { ...wk, pc: "loop", timer: "none", knownDue: Set() } else wk

  /** `onJobsChanged()`: `jobsChanged = true`, and `wake()`. */
  pure def onJobsChanged(wk: Worker): Worker = wakeUp({ ...wk, jobsChanged: true })

  /** A wakeup is sent: it reaches a worker that listens. */
  pure def notify(wk: Worker): Worker =
    if (wk.alive and wk.sub == "up") { ...wk, inbox: true } else wk

  /** A wakeup reaches a worker that listens, in the same step. */
  pure def notifyNow(wk: Worker): Worker =
    if (wk.alive and wk.sub == "up") onJobsChanged(wk) else wk

  /** The due time of job `r` changes, so the timer does not wait for it. */
  pure def forget(wk: Worker, r: int): Worker =
    { ...wk, knownDue: wk.knownDue.exclude(Set(r)) }

  /**
   * The LISTEN or SUBSCRIBE connection failed, and the worker knows:
   * `listening = false`. Wakeups on their way are lost. When it listened, it
   * calls `wake()`, so a worker that waits for a wakeup looks again, and
   * then polls.
   */
  pure def listenFailed(wk: Worker): Worker = {
    val wk1 = { ...wk, sub: "connecting", listening: false, inbox: false }
    if (wk.listening) wakeUp(wk1) else wk1
  }

  /** The smallest number from 0 that is not in `used`. */
  pure def firstFree(used: Set[int]): int =
    0.to(used.size()).fold(-1, (acc, i) => if (acc == -1 and not(used.contains(i))) i else acc)

  /**
   * Worker `wk` finds job `r` in time: without waiting for its `idleMs`
   * timer, when the job is due, or its lease ends.
   *
   * A worker that died starts again and looks. One that is at its
   * `concurrency` looks when a job ends. A broken connection that nobody
   * knows about is what `idleMs` is for, so it counts too.
   */
  pure def covers(wk: Worker, r: int, concurrency: int): bool = or {
    not(wk.alive),
    wk.pc != "sleep",
    wk.jobsChanged,
    wk.inbox,
    wk.inFlight >= concurrency,
    wk.timer == "poll",
    wk.sub == "lost",
    wk.knownDue.contains(r),
  }
}
