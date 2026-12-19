// -*- mode: Bluespec; -*-
/**
 * Runs of the shared live bus model that go through known cases step by
 * step. The last ones are the bugs the model found, which are fixed.
 */
module livebus_test {
  import livebus.* from "./livebus"

  /** `start()`, and the subscription is made. */
  action started =
    start
      .then(createSettles(0, true))
      .then(subscribeSettles(0, true))

  run startTest =
    initTlc
      .then(started)
      .expect(and {
        allInvariants,
        s.subscriber == 0,
        s.starts.get(0).pc == "resolved",
      })

  /** Lost: the timer subscribes again. */
  run lostTest =
    initTlc
      .then(started)
      .then(onError(0))
      .expect(and { allInvariants, s.subscriber == NONE, s.timer })
      .then(timerFires)
      .then(createSettles(1, false))
      .expect(and { allInvariants, s.timer })
      .then(timerFires)
      .then(createSettles(2, true))
      .then(subscribeSettles(2, true))
      .expect(and { allInvariants, s.subscriber == 2 })

  /** A shutdown while it subscribes: the subscriber is closed when it comes. */
  run shutdownWhileSubscribingTest =
    initTlc
      .then(start)
      .then(createSettles(0, true))
      .then(beforeShutdown)
      .then(subscribeSettles(0, true))
      .expect(and {
        allInvariants,
        s.subs.get(0).status == "closed",
        s.subscriber == NONE,
        s.starts.get(0).pc == "resolved",
      })

  /** `stop()` waits for the events sent before it, and while it waits. */
  run stopWaitsTest =
    initTlc
      .then(started)
      .then(send)
      .then(stop)
      .then(send)
      .then(publishSettles)
      .then(flushResumes(0))
      .expect(and { allInvariants, s.flushes.get(0).pc == "waiting" })
      .then(publishSettles)
      .then(flushResumes(0))
      .expect(and { allInvariants, s.flushes.get(0).pc == "done" })

  /** `onError` while `createSubscriber()` waits, like Redis when it can not connect. */
  run errorWhileCreatingTest =
    initTlc
      .then(start)
      .then(onError(0))
      .then(createSettles(0, false))
      .expect(and { allInvariants, s.stopped, s.starts.get(0).pc == "rejected" })

  /** Found: `stop()` alone, like a rollback, left the subscription open. */
  run stopAloneTest =
    initTlc
      .then(started)
      .then(stop)
      .expect(and { allInvariants, s.subscriber == NONE, s.subs.get(0).status == "closed" })

  /**
   * Found: a start, a shutdown and a start while the first subscribes made
   * two subscriptions, and one was never closed.
   */
  run startAgainTest =
    initTlc
      .then(start)
      .then(beforeShutdown)
      .then(start)
      .then(createSettles(0, true))
      .then(createSettles(1, true))
      .then(subscribeSettles(1, true))
      .expect(and {
        allInvariants,
        s.subs.get(0).status == "closed",
        s.subscriber == 1,
      })

  /**
   * Found: in the same case, when the first start failed, it marked the bus
   * stopped, and the second start left it without a subscription.
   */
  run firstStartFailsTest =
    initTlc
      .then(start)
      .then(beforeShutdown)
      .then(start)
      .then(createSettles(0, false))
      .then(createSettles(1, true))
      .then(subscribeSettles(1, true))
      .expect(and {
        allInvariants,
        not(s.stopped),
        s.subscriber == 1,
        s.starts.get(1).pc == "resolved",
      })
}
