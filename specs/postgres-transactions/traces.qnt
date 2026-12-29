// -*- mode: Bluespec; -*-
/**
 * Runs of the real code, checked against the model. A test with
 * POSTGRES_TRACE_DIR set writes each step of every `postgres.transaction()`
 * (see `transactionTraceChannel` in postgres.ts), and check-traces.ts turns
 * each transaction into a run of the steps below. Each step must be one the
 * model can take, and the state of the code before each step must be the
 * state of the model.
 *
 * See README.md.
 */
module traces {
  // A test can do more than the bounds the model checker uses.
  import transactions(MAX_FRAMES = 100, MAX_ACTIONS = 1000, MAX_FAULTS = 100).* from "./transactions"

  /** The state of the code before a step (`TransactionTraceState`). */
  type CodeState = {
    queue: int,
    savepoints: List[int],
    commitHooks: List[int],
    scopes: int,
    isBroken: bool,
    abortError: bool,
    isFinishing: bool,
    isReleased: bool,
    isCommitted: bool,
    isRolledBack: bool,
  }

  /** The model is in the same state as the code. */
  pure def agrees(st: State, c: CodeState): bool = and {
    st.queue.length() == c.queue,
    st.savepoints == c.savepoints,
    // After COMMIT, the model takes the hooks when the client is released,
    // and the code just after the end of the trace.
    (st.isCommitted and st.isReleased) or
      st.commitHooks.foldl([], (acc, hooks) => acc.append(hooks.length())) == c.commitHooks,
    // The code closes the scope of a nested transaction in a `finally`, some
    // ticks after its last query. The model does it in that step. In
    // between, the code refuses more, not less.
    st.scopes.length() <= c.scopes,
    st.isBroken == c.isBroken,
    st.abortError == c.abortError,
    st.isFinishing == c.isFinishing,
    st.isReleased == c.isReleased,
    st.isCommitted == c.isCommitted,
    st.isRolledBack == c.isRolledBack,
  }

  /**
   * The model agrees with the code, and every property holds. A step that
   * changes nothing, so a failed check is on a line of its own.
   */
  action stepCheck(c: CodeState): bool = all { agrees(s, c), allInvariants, s' = s }

  /** Prints the state of the model. check-traces.ts uses it on a failure. */
  val printModel: bool = q::debug("model", s) == s

  /**
   * The query at the head of the queue is done, as `result` in the code
   * (`TransactionTraceResult`). The code can not see whether the server ran
   * a query when the connection failed, so the model takes that it did not.
   */
  action stepQueryDone(kind: str, result: str): bool = all {
    s.queue.length() > 0,
    s.queue[0].kind == kind,
    // What the server would answer, when the connection works
    val answer = serverRun(s, s.queue[0]).result
    if (result == "notSent")
      all { s.isBroken, runQueryWith("normal") }
    else if (result == "transport")
      all {
        not(s.isBroken),
        // After an 'error' event, the model fails the query by itself
        if (s.connAlive) runQueryWith("transport") else runQueryWith("normal"),
      }
    else all {
      not(s.isBroken),
      s.connAlive,
      if (result == "ok") all { answer == "ok", runQueryWith("normal") }
      else if (result == "rollback") all { answer == "rollback", runQueryWith("normal") }
      else if (result == "aborted") all { answer == "error25P02", runQueryWith("normal") }
      // A Postgres error that the model expects, or one of its own
      else if (answer == "error") runQueryWith("normal")
      else all { result == "error", runQueryWith("serverError") },
    },
  }

  // The other steps (`TransactionTraceStep`), one by one

  def hasFrame(f: int): bool = s.frames.keys().contains(f)

  action stepBegin = init

  action stepUserQuery(f: int): bool = all { hasFrame(f), userQuery(f) }

  action stepOnCommit(f: int): bool = all { hasFrame(f), userOnCommit(f) }

  /** The code and the model number the frames in the same order. */
  action stepNested(f: int, child: int): bool = all {
    hasFrame(f),
    child == s.frames.keys().size(),
    userNested(f),
  }

  /**
   * `codeScopes` is the number of open scopes in the code. With one more after
   * the scope of the callback, the code sees a nested transaction that runs.
   * When the model has closed that one already, it is `callbackReturnsInGap`.
   */
  action stepCallbackReturns(f: int, codeScopes: int): bool = all {
    hasFrame(f),
    val i = indexOf(s.scopes, frame(s, f).scope)
    if (i != -1 and i == s.scopes.length() - 1 and codeScopes > s.scopes.length())
      callbackReturnsInGap(f)
    else callbackReturns(f),
  }

  action stepCallbackThrows(f: int): bool = all { hasFrame(f), callbackThrows(f) }

  action stepContinues(f: int): bool = all { hasFrame(f), frameContinues(f) }

  action stepClientError = clientError

  /**
   * The top-level `postgres.transaction()` is done: after its last query,
   * or when its callback ended on a broken connection, which ends it at
   * once. A nested transaction that it did not await can still run, and
   * have steps after this one.
   */
  action stepEnd = if (frame(s, 0).pc == "done") s' = s else topFinishes
}
