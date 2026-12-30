// -*- mode: Bluespec; -*-
/**
 * Runs of the Redis model that go through known cases step by step.
 */
module redis_jobs_test {
  import common.* from "./common"
  import redis_jobs.* from "./redis_jobs"

  /** Both workers are subscribed, looked for jobs and found none, and wait. */
  action bothIdle =
    listenUp(0)
      .then(listenUp(1))
      .then(claimStep(0, "ok"))
      .then(claimStep(1, "ok"))

  /** A job is added, a worker hears about it, runs it, and it is gone. */
  run jobRunsOnceTest =
    init
      .then(bothIdle)
      .expect(s.workers.get(0).pc == "sleep" and s.workers.get(0).timer == "idle")
      .then(enqueue(false, false))
      .expect(s.publishes == 1 and allInvariants)
      .then(publish)
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "success"))
      .then(finishStep(0, "ok"))
      .expect(and { allInvariants, s.jobs.get(0).done, pending(s) == Set() })

  /** PermanentJobError skips the retry. A manual retry gets it back. */
  run permanentErrorTest =
    init
      .then(bothIdle)
      .then(enqueue(true, false))
      .then(publish)
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "permanent"))
      .then(finishStep(0, "ok"))
      .expect(and { allInvariants, s.failed == Set(rawOf(0, 0, 1)), not(s.keyHeld) })
      .then(retryScan(KEY_ID))
      .then(retryApply(0))
      .expect(allInvariants)
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .expect(and { allInvariants, s.scheduled == Set(rawOf(0, 1, 1)), s.keyHeld })

  /**
   * Worker 0 stalls longer than the lease of a job with a key, and worker 1
   * takes it. The heartbeat and the failure of the first run change
   * nothing, and the key stays held until the second run is done.
   */
  run stalledWorkerIsFencedTest =
    init
      .then(bothIdle)
      .then(enqueue(true, false))
      .then(publish)
      .then(claimStep(0, "ok"))
      .then(leaseEnds(rawOf(0, 0, 0)))
      .expect(s.faults == 1)
      .then(claimStep(1, "ok"))
      .then(heartbeat(0))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .expect(and { allInvariants, s.keyHeld, s.processing == Set(rawOf(0, 0, 0)) })
      .then(jobReturns(1, "success"))
      .then(finishStep(1, "ok"))
      .expect(and { allInvariants, s.jobs.get(0).done, not(s.keyHeld) })

  /**
   * The finish of a job that is done fails. The job is not finished as
   * failed: it is still reserved, and runs again when its lease ends.
   */
  run doneJobIsNotFailedTest =
    init
      .then(bothIdle)
      .then(enqueue(false, false))
      .then(publish)
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "success"))
      .then(finishStep(0, "error"))
      .expect(and { allInvariants, s.processing == Set(rawOf(0, 0, 0)), s.failed == Set() })
      .then(leaseEnds(rawOf(0, 0, 0)))
      .expect(s.faults == 1)
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "success"))
      .then(finishStep(0, "ok"))
      .expect(allInvariants and s.jobs.get(0).done)

  /**
   * A job with a key fails all its runs, and frees the key. A new job takes
   * it, so a retry of the failed one leaves it failed.
   */
  run retriedJobNeedsTheKeyTest =
    init
      .then(bothIdle)
      .then(enqueue(true, false))
      .then(timerFires(0))
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .then(becomesDue(rawOf(0, 0, 1)))
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .expect(and { allInvariants, s.failed == Set(rawOf(0, 0, 2)), not(s.keyHeld) })
      .then(enqueue(true, false))
      .then(retryScan(KEY_ID))
      .then(retryApply(0))
      .expect(and { allInvariants, s.failed == Set(rawOf(0, 0, 2)), s.ready == Set(rawOf(1, 0, 0)) })

  /** Two retries of the same failed job at once move it once. */
  run retriesAtOnceTest =
    init
      .then(bothIdle)
      .then(enqueue(false, false))
      .then(timerFires(0))
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .then(becomesDue(rawOf(0, 0, 1)))
      .then(claimStep(0, "ok"))
      .then(jobReturns(0, "error"))
      .then(finishStep(0, "ok"))
      .then(retryScan(0))
      .then(retryScan(ALL))
      .then(retryApply(1))
      .then(retryApply(0))
      .expect(and { allInvariants, s.failed == Set(), s.ready == Set(rawOf(0, 1, 0)), s.publishes == 2 })

  /**
   * The claim ran, but the worker lost the reply. Nobody renews the lease,
   * so it ends, and a worker takes the job again.
   */
  run lostClaimIsTakenAgainTest =
    init
      .then(bothIdle)
      .then(enqueue(false, false))
      .then(publish)
      .then(claimStep(0, "lostReply"))
      .expect(s.workers.get(0).timer == "poll" and s.owner.get(rawOf(0, 0, 0)) == NO_RUN)
      .then(claimStep(1, "ok"))
      .expect(s.workers.get(1).knownDue.contains(rawOf(0, 0, 0)))
      .then(leaseEnds(rawOf(0, 0, 0)))
      .expect(s.faults == 1 and allInvariants)
      .then(timerFires(0))
      .then(claimStep(0, "ok"))
      .expect(s.owner.get(rawOf(0, 0, 0)) == 0 and allInvariants)

  /**
   * The wakeup connection of both workers fails while they wait. They poll
   * until they are subscribed again, so they find a job that is added then.
   */
  run lostSubscribePollsTest =
    init
      .then(bothIdle)
      .then(listenFails(0))
      .then(listenFails(1))
      .then(enqueue(false, false))
      .then(publish)
      .expect(allInvariants)
}
