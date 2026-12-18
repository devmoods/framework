// -*- mode: Bluespec; -*-
/**
 * Runs of the real code, checked against the model of the app resources. A
 * test with RESOURCES_TRACE_DIR set writes each step of `start()` and the
 * shutdown of every app (see `resourcesTraceChannel` in listen.ts), and
 * check-resources-traces.ts turns each app into a run of the steps below.
 * Each step must be one the model can take, and the state of the code
 * before each step must be the state of the model.
 *
 * See README.md.
 */
module resources_traces {
  import resources.* from "./resources"

  /** The state of the code before a step (`ResourcesTraceState`). */
  type CodeState = {
    started: List[int],
    starting: bool,
    handlers: bool,
    stopping: bool,
    listening: bool,
  }

  /**
   * The model is in the same state as the code. The server listens a little
   * before `start()` goes on after `ctl.start()`: the model takes both in
   * one step.
   */
  pure def agrees(st: State, c: CodeState): bool = and {
    st.started == c.started,
    (st.starting != NONE) == c.starting,
    st.handlers == c.handlers,
    st.stopping == c.stopping,
    st.listening == c.listening or st.calls.foldl(false, (acc, call) => acc or call.pc == "listen"),
  }

  /**
   * The model agrees with the code, and every property holds. A step that
   * changes nothing, so a failed check is on a line of its own.
   */
  action stepCheck(c: CodeState): bool = all { agrees(s, c), allInvariants, s' = s }

  /** Prints the state of the model. check-resources-traces.ts uses it on a failure. */
  val printModel: bool = q::debug("model", s) == s

  /** An app with `resources` resources. A test can do more than the bounds. */
  action stepInit(resources: int): bool =
    s' = initialState({ resources: resources, maxStarts: 1000, maxFaults: 1000 })

  // The steps (`ResourcesTraceStep`), one by one

  /** The code numbers the `start()` calls in the same order. */
  action stepStart(call: int): bool = all { s.calls.length() == call, startCall }

  action stepSignal: bool = signal

  action stepResourceStartSettles(id: int, ok: bool): bool = resourceStartSettles(id, ok)

  action stepRunRejects(id: int): bool = runRejects(id)

  action stepStopSettles(id: int, ok: bool): bool = stopSettles(id, ok)

  /**
   * `start()` call `k` goes on after what it waited for (`at`). In the code,
   * `ok` says if that resolved. For the `starting` promise, the model knows
   * that from the run.
   */
  action stepCallResumes(k: int, at: str, ok: bool): bool = {
    val c = s.calls[k]
    all {
      c.pc == at,
      if (at == "run")
        all { (s.runs.get(c.runId).status == "resolved") == ok, callResumes(k, true) }
      else
        callResumes(k, ok),
    }
  }

  /**
   * The shutdown goes on after what it waited for (`phase`), and for the
   * hooks of a resource, of that resource (else -1).
   */
  action stepShutdownResumes(phase: str, resource: int, ok: bool): bool = {
    val sd = s.shutdown
    all {
      sd.phase == phase,
      (phase == "beforeRes" or phase == "afterRes") implies sd.order[sd.i] == resource,
      shutdownResumes(ok),
    }
  }

  /** `process.exit(code)`: the model exited too, with the same code. */
  action stepExit(code: int): bool = all { exited(s), s.exitCode == code, s' = s }
}
