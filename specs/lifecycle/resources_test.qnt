// -*- mode: Bluespec; -*-
/**
 * Runs of the resources model that go through known cases step by step.
 * `init` has 3 resources.
 */
module resources_test {
  import resources.* from "./resources"

  /** `start()` call `k` starts all three, calls `onStart()` and listens. */
  action startsAll(k: int, id: int): bool =
    startCall
      .then(resourceStartSettles(id, true))
      .then(resourceStartSettles(id, true))
      .then(resourceStartSettles(id, true))
      // onStart() is called
      .then(callResumes(k, true))
      // ctl.start() is called
      .then(callResumes(k, true))
      // it listens
      .then(callResumes(k, true))

  /** A signal when the app listens, to the first `stop()`. */
  action signalToStops =
    signal
      // delay, beforeShutdown() of the app, of 2, 1 and 0, drain, onShutdown()
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))

  /** From the stops: afterShutdown() of the app, of 2, 1 and 0, exit. */
  action afterToExit =
    shutdownResumes(true)
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))

  /** Starts in list order, stops in reverse, and exits with 0. */
  run startThenShutdownTest =
    init
      .then(startsAll(0, 0))
      .expect(and { s.listening, s.started == [0, 1, 2], s.calls[0].pc == "resolved", allInvariants })
      .then(signalToStops)
      .expect(and {
        s.shutdown.order == [2, 1, 0],
        s.res.keys().forall(i => s.res.get(i).befores == 1),
        not(s.listening),
        s.res.get(2).stopRunning,
        s.started == [0, 1],
        allInvariants,
      })
      .then(stopSettles(0, true))
      .expect(s.res.get(1).stopRunning)
      .then(stopSettles(0, true))
      .then(stopSettles(0, true))
      .expect(s.loops.get(0).done)
      .then(afterToExit)
      .expect(and {
        exited(s),
        s.exitCode == 0,
        s.res.keys().forall(i => s.res.get(i).afters == 1),
        allInvariants,
        allStoppedAtExit,
      })

  /** A `stop()` that fails: `destroy()`, the next stops, and exit 1. */
  run failedStopTest =
    init
      .then(startsAll(0, 0))
      .then(signalToStops)
      .then(stopSettles(0, true))
      .then(stopSettles(0, false))
      .expect(and { s.res.get(1).destroys == 1, s.res.get(0).stopRunning, allInvariants })
      .then(stopSettles(0, true))
      .then(afterToExit)
      .expect(and { exited(s), s.exitCode == 1, allInvariants, allStoppedAtExit })

  /**
   * Resource 1 fails to start: 0 is stopped, `start()` rejects and removes
   * the handlers. A new `start()` starts all again.
   */
  run failedStartTest =
    init
      .then(startCall)
      .then(resourceStartSettles(0, true))
      .then(resourceStartSettles(0, false))
      .expect(and { s.runs.get(0).status == "rollback", s.res.get(0).stopRunning, allInvariants })
      .then(stopSettles(0, true))
      .then(runRejects(0))
      // The catch of start(): stopResources() has nothing left
      .then(callResumes(0, true))
      .then(callResumes(0, true))
      .expect(and {
        s.calls[0].pc == "rejected",
        not(s.handlers),
        s.starting == NONE,
        s.started == [],
        s.res.get(2).startOk == 0,
        allInvariants,
      })
      .then(startsAll(1, 1))
      .expect(and { s.listening, s.res.get(0).startOk == 2, s.handlers, allInvariants })

  /** `onStart()` fails: the resources are stopped, last first. */
  run failedOnStartTest =
    init
      .then(startCall)
      .then(resourceStartSettles(0, true))
      .then(resourceStartSettles(0, true))
      .then(resourceStartSettles(0, true))
      .then(callResumes(0, true))
      .then(callResumes(0, false))
      .expect(and { s.calls[0].pc == "rollback", s.res.get(2).stopRunning, allInvariants })
      .then(stopSettles(0, true))
      .then(stopSettles(0, true))
      .then(stopSettles(0, true))
      .then(callResumes(0, true))
      .expect(and { s.calls[0].pc == "rejected", s.started == [], allInvariants })

  /**
   * A signal while `onStart()` runs: no stops, `afterShutdown()` of the
   * three, and the app still starts to listen. The properties of a signal
   * before the app listens do not hold.
   */
  run signalBeforeListenTest =
    init
      .then(startCall)
      .then(resourceStartSettles(0, true))
      .then(resourceStartSettles(0, true))
      .then(resourceStartSettles(0, true))
      .then(callResumes(0, true))
      .then(signal)
      .expect(and { s.shutdown.phase == "afterApp", s.shutdown.order == [2, 1, 0] })
      .then(callResumes(0, true))
      .then(callResumes(0, true))
      .expect(and { s.listening, allInvariants, not(noListenAfterSignal) })
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .expect(and {
        exited(s),
        s.exitCode == 0,
        s.res.keys().forall(i => s.res.get(i).stops == 0 and s.res.get(i).afters == 1),
        allInvariants,
        not(allStoppedAtExit),
      })

  /**
   * A signal while resource 1 starts, and then it fails: the rollback of
   * `start()` stops 0 while `onSignal()` calls its `afterShutdown()`.
   */
  run afterShutdownDuringRollbackTest =
    init
      .then(startCall)
      .then(resourceStartSettles(0, true))
      .then(signal)
      .then(resourceStartSettles(0, false))
      .expect(s.res.get(0).stopRunning)
      .then(shutdownResumes(true))
      .expect(and { s.res.get(0).afters == 1, allInvariants, not(noAfterShutdownDuringStop) })

  /**
   * An app without resources: `startResources()` resolves at once, and a
   * shutdown has no hooks of resources and nothing to stop.
   */
  run noResourcesTest =
    (s' = initialState({ ...SIMULATION, resources: 0 }))
      .then(startCall)
      .expect(and { s.runs.get(0).status == "resolved", s.started == [], allInvariants })
      .then(callResumes(0, true))
      .then(callResumes(0, true))
      .then(callResumes(0, true))
      .expect(and { s.listening, allInvariants })
      // delay, beforeShutdown() of the app, drain, onShutdown(), the stops,
      // afterShutdown() of the app
      .then(signal)
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .expect(s.shutdown.phase == "drain")
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .expect(s.loops.get(0).done)
      .then(shutdownResumes(true))
      .then(shutdownResumes(true))
      .expect(and { exited(s), s.exitCode == 0, allInvariants })
}
