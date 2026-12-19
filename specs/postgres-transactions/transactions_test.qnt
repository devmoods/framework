// -*- mode: Bluespec; -*-
/**
 * Runs of the model that go through known cases step by step. Each one
 * checks all the properties after every step.
 */
module transactions_test {
  // The bounds of the module `bounded` in transactions.qnt
  import transactions(MAX_FRAMES = 4, MAX_ACTIONS = 5, MAX_FAULTS = 1).* from "./transactions"

  /** The next query is done, like the server would do it. */
  action ok = runQueryWith("normal")

  /** A nested transaction is rolled back, and the outer one commits. */
  run nestedRollbackThenCommitTest =
    init
      .then(ok) // BEGIN
      .then(userNested(0))
      .then(ok) // SAVEPOINT sp_1
      .then(userQuery(1))
      .then(ok)
      .then(callbackThrows(1))
      .then(frameContinues(1))
      .then(ok) // ROLLBACK TO SAVEPOINT sp_1
      .then(frameContinues(1))
      .then(ok) // RELEASE SAVEPOINT sp_1
      .then(userOnCommit(0))
      .then(userQuery(0))
      .then(ok)
      .then(callbackReturns(0))
      .then(frameContinues(0))
      .then(ok) // COMMIT
      .then(topFinishes)
      .expect(and {
        allInvariants,
        s.isCommitted,
        s.hooksRun == [0],
        s.srvCommitted == Set(0),
        s.releasedAsReusable,
      })

  /**
   * onCommit() from the outer transaction while a nested one runs is
   * refused. In the list of the nested one, the hook would be dropped when
   * that one rolls back, while the outer one commits.
   */
  run onCommitOutsideOfNestedTransactionTest =
    init
      .then(ok) // BEGIN
      .then(userNested(0))
      .then(ok) // SAVEPOINT sp_1
      .expect(not(canQuery(s, frame(s, 0).scope)))
      .then(userOnCommit(1))
      .expect(s.commitHooks == [[], [0]])

  /**
   * A nested transaction that is not awaited has written when the callback
   * of the top-level transaction returns. COMMIT would save that, also when
   * the nested one fails later, so the transaction rolls back.
   */
  run topLevelReturnsWhileNestedRunsTest =
    init
      .then(ok) // BEGIN
      .then(userNested(0))
      .then(ok) // SAVEPOINT sp_1
      .then(userQuery(1))
      .then(userOnCommit(1))
      .then(ok)
      .then(callbackReturns(0))
      .expect(frame(s, 0).pc == "waitRollback")
      .then(frameContinues(0))
      .then(ok) // ROLLBACK
      .then(callbackReturns(1))
      .then(frameContinues(1)) // RELEASE is refused
      .then(frameContinues(1)) // ROLLBACK TO too
      .then(topFinishes)
      .expect(and {
        isDone(s),
        allInvariants,
        s.isRolledBack,
        s.hooksRun == [],
        s.srvCommitted == Set(),
        frame(s, 1).outcome == "err",
      })

  /** The same, one level down: the savepoint is rolled back, not released. */
  run nestedReturnsWhileNestedRunsTest =
    init
      .then(ok) // BEGIN
      .then(userNested(0))
      .then(ok) // SAVEPOINT sp_1
      .then(userNested(1))
      .then(ok) // SAVEPOINT sp_2
      .then(userQuery(2))
      .then(ok)
      .then(callbackReturns(1))
      .expect(frame(s, 1).pc == "rbWait")
      .then(frameContinues(1))
      .then(ok) // ROLLBACK TO SAVEPOINT sp_1
      .then(frameContinues(1))
      .then(ok) // RELEASE SAVEPOINT sp_1
      .then(callbackThrows(2))
      .then(frameContinues(2))
      .then(callbackReturns(0))
      .then(frameContinues(0))
      .then(ok) // COMMIT
      .then(topFinishes)
      .expect(and {
        isDone(s),
        allInvariants,
        s.isCommitted,
        s.srvCommitted == Set(),
        frame(s, 1).outcome == "err",
        frame(s, 2).outcome == "err",
      })

  /**
   * The callback throws while a nested transaction it did not await creates
   * its savepoint. The nested one starts, but its queries are refused. It
   * fails after the ROLLBACK, but before the top-level one is done. Found by
   * the simulation (transaction.simulation.spec.ts in the postgres tests).
   */
  run topLevelThrowsWhileNestedStartsTest =
    init
      .then(ok) // BEGIN
      .then(userNested(0))
      .then(callbackThrows(0))
      .then(ok) // SAVEPOINT sp_1
      .then(frameContinues(0))
      .expect(not(canQuery(s, frame(s, 1).scope)))
      .then(callbackThrows(1))
      .then(ok) // ROLLBACK
      .expect(and { frame(s, 0).pc == "endRolledBack", not(s.isReleased) })
      .then(frameContinues(1)) // ROLLBACK TO is refused
      .then(topFinishes)
      .expect(and {
        isDone(s),
        allInvariants,
        s.isRolledBack,
        s.srvCommitted == Set(),
        frame(s, 1).outcome == "err",
      })
}
