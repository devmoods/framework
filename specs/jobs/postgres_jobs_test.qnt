// -*- mode: Bluespec; -*-
/**
 * Runs of the Postgres model that go through known cases step by step.
 */
module postgres_jobs_test {
  import common.* from "./common"
  import postgres_jobs.* from "./postgres_jobs"

  /** Both workers listen, looked for jobs and found none, and wait. */
  action bothIdle =
    listenUp(0)
      .then(listenUp(1))
      .then(claimStep(0, "ok"))
      .then(nextDueStep(0))
      .then(claimStep(1, "ok"))
      .then(nextDueStep(1))

  /** A job is added, a worker hears about it, runs it, and it is gone. */
  run jobRunsOnceTest =
    init
      .then(bothIdle)
      .expect(s.workers.get(0).pc == "sleep" and s.workers.get(0).timer == "idle")
      .then(enqueue(false, false))
      .expect(s.workers.get(0).inbox and allInvariants)
      .then(deliver(0))
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "success"))
      .then(finishStep(0, "ok"))
      .expect(and {
        allInvariants,
        s.jobs.get(0).done,
        not(row(s, 0).present),
        s.workers.get(0).inFlight == 0,
      })

  /** PermanentJobError skips the retry. A manual retry gets it back. */
  run permanentErrorTest =
    init
      .then(bothIdle)
      .then(enqueue(true, false))
      .then(deliver(0))
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "permanent"))
      .then(finishStep(0, "ok"))
      .expect(and { allInvariants, row(s, KEY_ID).failed, row(s, KEY_ID).attempts == 1 })
      .then(retryFailed(KEY_ID))
      .expect(allInvariants)
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .expect(and { allInvariants, not(row(s, KEY_ID).failed), row(s, KEY_ID).attempts == 1 })

  /**
   * Worker 0 stalls longer than the lease, and worker 1 takes the job.
   * The heartbeat and the end of the first run do not change it.
   */
  run stalledWorkerIsFencedTest =
    init
      .then(bothIdle)
      .then(enqueue(false, false))
      .then(deliver(0))
      .then(claimStep(0, "ok"))
      .then(leaseEnds(0))
      .expect(s.faults == 1)
      .then(deliver(1))
      .then(claimStep(1, "ok"))
      .then(heartbeat(0))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .expect(and { allInvariants, row(s, 0).owner == 1, row(s, 0).attempts == 0 })
      .then(jobReturns(1, "success"))
      .then(finishStep(1, "ok"))
      .expect(allInvariants and s.jobs.get(0).done)

  /**
   * A job with a key fails all its runs. Then a job with the same key
   * replaces it.
   */
  run keyedJobReplacesFailedOneTest =
    init
      .then(bothIdle)
      .then(enqueue(true, false))
      .then(deliver(0))
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .expect(not(row(s, KEY_ID).due))
      .then(becomesDue(KEY_ID))
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .expect(row(s, KEY_ID).failed and allInvariants)
      .then(enqueue(true, false))
      .expect(and {
        allInvariants,
        s.jobs.get(0).removed,
        row(s, KEY_ID).job == 1,
        not(row(s, KEY_ID).failed),
      })

  /** A job with a key that waits keeps the key. */
  run keyedJobIsAddedOnceTest =
    init
      .then(enqueue(true, true))
      .then(enqueue(true, false))
      .expect(and { allInvariants, s.jobs.keys() == Set(0), not(row(s, KEY_ID).due) })

  /**
   * The claim ran, but the worker lost the reply. Nobody renews the lease,
   * so it ends, and a worker takes the job again.
   */
  run lostClaimIsTakenAgainTest =
    init
      .then(bothIdle)
      .then(enqueue(false, false))
      .then(deliver(0))
      .then(claimStep(0, "lostReply"))
      .expect(s.workers.get(0).timer == "poll" and row(s, 0).owner == NO_RUN)
      .then(timerFires(0))
      .then(claimStep(0, "ok"))
      .then(nextDueStep(0))
      .expect(s.workers.get(0).knownDue.contains(0))
      .then(leaseEnds(0))
      .expect(s.faults == 1 and allInvariants)
      .then(timerFires(0))
      .then(claimStep(0, "ok"))
      .expect(row(s, 0).owner == 0 and allInvariants)

  /** A job that retried, then failed, is retried by hand and runs again. */
  run retryFailedJobTest =
    init
      .then(bothIdle)
      .then(enqueue(false, false))
      .then(deliver(0))
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .then(becomesDue(0))
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .expect(row(s, 0).failed and row(s, 0).attempts == 2)
      .then(retryFailed(0))
      .expect(and { allInvariants, not(row(s, 0).failed), row(s, 0).attempts == 0, s.workers.get(1).inbox })
      .then(deleteFailed)
      .expect(row(s, 0).present)

  /**
   * The LISTEN connection of both workers fails while they wait. They poll
   * until they listen again, so they find a job that is added then.
   */
  run lostListenPollsTest =
    init
      .then(bothIdle)
      .then(listenFails(0))
      .then(listenFails(1))
      .then(enqueue(false, false))
      .expect(allInvariants)
}
