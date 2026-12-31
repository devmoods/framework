// -*- mode: Bluespec; -*-
/**
 * Runs of the sync model that go through known cases step by step.
 */
module sync_test {
  import sync.* from "./sync"

  /** 2 devices with a tab each, room for the edits and faults of the tests. */
  pure val TWO_DEVICES: Bounds = { ...TLC_SYNC_BOUNDS, maxEdits: 6, maxBad: 1, maxFaults: 4, maxResets: 3, events: true, editRows: ROWS, ownValues: false }

  /** 1 device with 2 tabs. */
  pure val TWO_TABS: Bounds = { ...TWO_DEVICES, tabs: Map(0 -> 0, 1 -> 0), maxClears: 1 }

  action initDevices = s' = initialState(TWO_DEVICES)

  action initTwoTabs = s' = initialState(TWO_TABS)

  /** The client before the fix. */
  action initMergeSent = s' = initialState({ ...TWO_DEVICES, mergeSent: true })

  /** A restore that keeps the epoch of the backup. */
  action initSameEpoch = s' = initialState({ ...TWO_DEVICES, restoreBumpsEpoch: false })

  /** The server handles the request the run of tab `t` waits for. */
  action serveTab(t: int, fault: str): bool = all {
    s.requests.exists(q => q.tab == t),
    nondet q = s.requests.filter(q => q.tab == t).oneOf()
    serve(q, fault),
  }

  /** The server handles a request that nobody waits for any more. */
  action serveLate(fault: str): bool = all {
    s.requests.exists(q => q.tab == NONE),
    nondet q = s.requests.filter(q => q.tab == NONE).oneOf()
    serve(q, fault),
  }

  /** A sync starts, and gets the lock. */
  action begin(t: int): bool = poll(t).then(runStarts(t)).then(runLocks(t))

  /** A batch is pushed and answered. */
  action pushBatch(t: int): bool = pushStarts(t).then(serveTab(t, "none")).then(pushAnswered(t))

  /** A page is pulled and stored. */
  action pullPage(t: int): bool = pullStarts(t).then(serveTab(t, "none")).then(pullAnswered(t))

  /** No edits are left to push: on to the pull. */
  action pushDone(t: int): bool = pushStarts(t).expect(s.tabs.get(t).pc == "pull")

  /** A run that pushes one batch and pulls one page, to the end. */
  action syncOnce(t: int): bool =
    begin(t).then(pushBatch(t)).then(pushDone(t)).then(pullPage(t)).then(runFinishes(t))

  /** A run with nothing to push that pulls one page. */
  action pullOnce(t: int): bool = begin(t).then(pushDone(t)).then(pullPage(t)).then(runFinishes(t))

  def view(d: int): str -> LocalRow = viewOf(s.store.get(d))

  def outbox(d: int): List[Op] = s.store.get(d).outbox

  /**
   * One size check in unsent(). Count the separator now. The text since
   * the last encoding, including this operation, has between one and three
   * UTF-8 bytes per UTF-16 code unit. Check against counting every byte.
   */
  run batchBytesTest = initDevices.expect({
    val limit = 8
    0.to(limit).forall(counted => 1.to(limit + 1).forall(units =>
      units.to(3 * units).forall(actual => {
        val bytes = counted + 1
        val measured = if (bytes + 3 * units > limit) bytes + actual else bytes
        (measured > limit) == (bytes + actual > limit)
      })
    ))
  })

  /** A poll at the current revision still needs to check the epoch. */
  run pollAtCurrentRevisionTest =
    initDevices
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(syncOnce(0))
      .expect(page(s.server, 1, 0, 1) == { ...NO_RESPONSE, status: 200, cursor: 1 })
      .then(bumpEpoch)
      .expect(and {
        page(s.server, 1, 0, 1).reset,
        page(s.server, 1, 0, 1).changes.size() == 1,
        page(s.server, 1, NONE, 1) == { ...NO_RESPONSE, status: 200, cursor: 1, epoch: 1 },
      })

  /** Two devices see each other's edits. */
  run twoDevicesConvergeTest =
    initDevices
      .then(edit(0, "insert", "p1", 1, "", false))
      .expect(view(0) == Map("p1" -> { v: 1, parent: "" }))
      .then(syncOnce(0))
      .expect(and {
        allInvariants,
        s.server.revision == 1,
        outbox(0).length() == 0,
        view(0) == liveRows(s.server),
        s.tabs.get(0).pc == "idle",
      })
      .then(pullOnce(1))
      .expect(and { allInvariants, view(1) == liveRows(s.server) })
      .then(edit(1, "update", "p1", 2, "", false))
      .then(syncOnce(1))
      .then(pullOnce(0))
      .expect(and { allInvariants, view(0) == Map("p1" -> { v: 2, parent: "" }), view(1) == view(0) })

  /**
   * A confirmed edit stays on top of the rows until a pull has it, also
   * when another device changed the row in between.
   */
  run confirmedEditStaysTest =
    initDevices
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(syncOnce(0))
      .then(pullOnce(1))
      .then(edit(1, "update", "p1", 2, "", false))
      .then(begin(1))
      .then(pushBatch(1))
      .expect(and {
        allInvariants,
        // Confirmed at revision 2, and the rows are still at 1
        outbox(1).length() == 1,
        outbox(1)[0].revision == 2,
        s.store.get(1).cursor == 1,
        view(1).get("p1").v == 2,
      })
      .then(pushDone(1))
      .then(pullPage(1))
      .expect(and { allInvariants, outbox(1).length() == 0, view(1).get("p1").v == 2 })

  /**
   * Pages of one row each, while the other device deletes the parent and,
   * with it, the child.
   */
  run pagesWhileDeletingTest =
    initDevices
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(edit(0, "insert", "c1", 1, "p1", false))
      .then(begin(0))
      .then(pushBatch(0))
      .then(pushDone(0))
      .then(pullPage(0))
      .then(pullPage(0))
      .then(runFinishes(0))
      .expect(and { allInvariants, s.server.revision == 2, view(0) == liveRows(s.server) })
      .then(begin(1))
      .then(pushDone(1))
      .then(pullPage(1))
      .expect(and { s.store.get(1).cursor == 1, s.tabs.get(1).pc == "pull" })
      .then(edit(0, "delete", "p1", 0, "", false))
      .then(begin(0))
      .then(pushBatch(0))
      .expect(and { allInvariants, s.server.revision == 4, liveRows(s.server) == Map() })
      .then(pullPage(1))
      .then(pullPage(1))
      .expect(and { allInvariants, s.store.get(1).cursor == 4, view(1) == Map(), s.tabs.get(1).pc == "finish" })

  /**
   * Deletion wins: an edit made without the delete changes nothing, and a
   * child inserted under the deleted parent is dropped.
   */
  run deletionWinsTest =
    initDevices
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(syncOnce(0))
      .then(pullOnce(1))
      .then(edit(0, "delete", "p1", 0, "", false))
      .then(syncOnce(0))
      .then(edit(1, "update", "p1", 2, "", false))
      .then(edit(1, "insert", "c1", 1, "p1", false))
      .then(begin(1))
      .then(pushBatch(1))
      .expect(and {
        allInvariants,
        s.server.revision == 2,
        liveRows(s.server) == Map(),
        s.server.rows.get("p1").deleted,
        not(s.server.rows.keys().contains("c1")),
      })
      .then(pushDone(1))
      .then(pullPage(1))
      .expect(and { allInvariants, view(1) == Map() })

  /** IDs and parents in another space are refused, and the client drops them. */
  run otherSpaceTest =
    initDevices
      .then(edit(0, "insert", "px", 1, "", false))
      .then(edit(0, "insert", "c1", 1, "px", false))
      .then(edit(0, "delete", "px", 0, "", false))
      .then(begin(0))
      .then(pushBatch(0))
      .expect(and {
        allInvariants,
        s.server.revision == 0,
        // The delete did nothing, and is not refused: the row is gone to the client
        s.server.refused.size() == 2,
        outbox(0).length() == 1,
      })
      .then(pushBatch(0))
      .then(pushDone(0))
      .then(pullPage(0))
      .expect(and { allInvariants, outbox(0).length() == 0, view(0) == Map() })

  /**
   * A push whose answer is lost is sent again with the same operation id,
   * and changes nothing the second time. A push that times out before the
   * server gets it, and arrives after the next one, changes nothing either.
   */
  run retriedPushTest =
    initDevices
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(begin(0))
      .then(pushStarts(0))
      .then(serveTab(0, "lost"))
      .then(timeout(0, false))
      .expect(and { allInvariants, s.server.revision == 1, outbox(0)[0].revision == NONE })
      .then(syncOnce(0))
      .expect(and { allInvariants, s.server.revision == 1, outbox(0).length() == 0, s.server.effects.get(1) == 1 })
      .then(edit(0, "update", "p1", 2, "", false))
      .then(begin(0))
      .then(pushStarts(0))
      .then(timeout(0, false))
      .then(syncOnce(0))
      .expect(and { allInvariants, s.server.revision == 2 })
      .then(serveLate("none"))
      .expect(and { allInvariants, s.server.revision == 2, s.server.effects.get(3) == 1 })

  /** A 413 halves the batch, and a 413 for one operation drops it. */
  run tooLargeTest =
    initDevices
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(edit(0, "insert", "c1", 1, "p1", false))
      .then(begin(0))
      .then(pushStarts(0))
      .then(serveTab(0, "tooLarge"))
      .then(pushAnswered(0))
      .expect(and { s.tabs.get(0).limit == 1, outbox(0).length() == 2 })
      .then(pushBatch(0))
      .expect(and { allInvariants, s.server.revision == 1 })
      .then(pushStarts(0))
      .then(serveTab(0, "tooLarge"))
      .then(pushAnswered(0))
      .expect(and { allInvariants, outbox(0).length() == 1, s.droppedInserts == Set("c1") })

  /**
   * A push of a user who may not write gets a 403. The edit is kept, and the
   * pull still brings the changes of others. The run fails, so a sync asked
   * for as it ends does not start another. The edit arrives once the user
   * may write.
   */
  run forbiddenPushTest =
    initDevices
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(syncOnce(0))
      .then(edit(1, "insert", "c1", 2, "p1", false))
      .then(begin(1))
      .then(pushStarts(1))
      .then(serveTab(1, "forbidden"))
      .then(pushAnswered(1))
      .expect(and { s.tabs.get(1).pc == "pull", outbox(1).length() == 1, s.server.revision == 1 })
      .then(pullPage(1))
      .expect(and {
        allInvariants,
        s.tabs.get(1).pc == "finish",
        s.store.get(1).rows == liveRows(s.server),
        outbox(1).length() == 1,
        view(1) == Map("p1" -> { v: 1, parent: "" }, "c1" -> { v: 2, parent: "p1" }),
      })
      .then(poll(1))
      .then(runFinishes(1))
      .expect(and { allInvariants, s.tabs.get(1).pc == "idle" })
      .then(syncOnce(1))
      .expect(and { allInvariants, outbox(1).length() == 0, view(1) == liveRows(s.server), s.server.revision == 2 })

  /**
   * An edit is not merged into an operation that was sent. Here the push
   * times out, the user edits the row again, and the first push arrives
   * after the second.
   */
  run noMergeIntoSentTest =
    initDevices
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(syncOnce(0))
      .then(edit(0, "update", "p1", 2, "", false))
      .then(begin(0))
      .then(pushStarts(0))
      .then(timeout(0, false))
      .then(edit(0, "update", "p1", 1, "", false))
      .expect(outbox(0).length() == 2)
      .then(syncOnce(0))
      .then(serveLate("none"))
      .expect(and { allInvariants, s.server.rows.get("p1").v == 1 })

  /**
   * The client before the fix merged the edit into the sent operation,
   * with a new id. The late push then overwrote the newer edit.
   */
  run mergeIntoSentLosesEditTest =
    initMergeSent
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(syncOnce(0))
      .then(edit(0, "update", "p1", 2, "", false))
      .then(begin(0))
      .then(pushStarts(0))
      .then(timeout(0, false))
      .then(edit(0, "update", "p1", 1, "", false))
      .expect(outbox(0).length() == 1)
      .then(syncOnce(0))
      .then(serveLate("none"))
      .expect(and { not(ownEditsInOrder), s.server.rows.get("p1").v == 2 })

  /**
   * After a restore, a client whose cursor is ahead of the server starts
   * over, and sends its edits again.
   */
  run restoreTest =
    initDevices
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(syncOnce(0))
      .then(takeBackup)
      .then(edit(0, "update", "p1", 2, "", false))
      .then(begin(0))
      .then(pushBatch(0))
      .then(restore)
      .expect(and { s.server.revision == 1, outbox(0)[0].revision == 2 })
      .then(pushDone(0))
      .then(pullPage(0))
      .expect(and { allInvariants, outbox(0)[0].revision == NONE, s.tabs.get(0).pc == "push" })
      .then(pushBatch(0))
      .then(pushDone(0))
      .then(pullPage(0))
      .then(runFinishes(0))
      .expect(and { allInvariants, s.server.rows.get("p1").v == 2, view(0) == liveRows(s.server) })

  /**
   * A restore that does not change the epoch: once the server has as many
   * revisions again as the client's cursor, the client can not tell, and
   * keeps rows the server lost.
   */
  run restoreWithoutEpochTest =
    initSameEpoch
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(syncOnce(0))
      .then(takeBackup)
      .then(edit(0, "update", "p1", 2, "", false))
      .then(syncOnce(0))
      .then(restore)
      .then(pullOnce(1))
      .then(edit(1, "insert", "c1", 1, "p1", false))
      .then(syncOnce(1))
      .then(pullOnce(0))
      .expect(and {
        s.store.get(0).cursor == s.server.revision,
        not(rowsMatchServer),
        view(0) == Map("p1" -> { v: 2, parent: "" }),
      })

  /**
   * `clear()` in one tab while the other tab's push is on its way: the run
   * stops, and the answer does not bring the edits back.
   */
  run clearWhilePushingTest =
    initTwoTabs
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(begin(1))
      .then(pushStarts(1))
      .then(clearStarts(0, true))
      .then(clearStopsAgain(0))
      .then(clearEnds(0))
      .then(serveTab(1, "none"))
      // So pushAnswered(1) can not happen
      .expect(and { s.tabs.get(1).answered, cleared(s, 1) })
      .then(runSeesCleared(1))
      .then(edit(0, "insert", "c1", 1, "p1", false))
      .expect(and {
        allInvariants,
        outbox(0).length() == 1,
        outbox(0)[0].row == "c1",
        s.tabs.get(1).pc == "idle",
      })

  /**
   * A write that read the space before `clear()` removed it writes it
   * back, and `clear()` removes it again, under the lock.
   */
  run clearRemovesWriteBackTest =
    initTwoTabs
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(clearStarts(0, false))
      .then(edit(1, "update", "p1", 2, "", false))
      .then(clearStopsAgain(0))
      .then(clearEnds(0))
      .expect(and { allInvariants, not(stored(s, 0)) })
      .then(begin(1))
      .expect(and { allInvariants, outbox(0).length() == 0 })

  /** A new client version pulls everything again, and sends unconfirmed edits again. */
  run newVersionTest =
    initDevices
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(begin(0))
      .then(pushBatch(0))
      .expect(outbox(0)[0].revision == 1)
      .then(newVersion(0))
      .expect(and { allInvariants, s.store.get(0).cursor == 0, outbox(0)[0].revision == NONE })
      .then(syncOnce(0))
      .expect(and { allInvariants, outbox(0).length() == 0, view(0) == liveRows(s.server) })

  /** An SSE event during a run makes it pull again. */
  run eventDuringRunTest =
    initDevices
      .then(pullOnce(1))
      .then(begin(1))
      .then(pushDone(1))
      .then(pullStarts(1))
      .then(serveTab(1, "none"))
      .then(edit(0, "insert", "p1", 1, "", false))
      .then(syncOnce(0))
      .then(eventArrives(1, 1, false))
      .expect(s.tabs.get(1).want == 1)
      .then(pullAnswered(1))
      .expect(and { s.tabs.get(1).pc == "push", view(1) == Map() })
      .then(pushDone(1))
      .then(pullPage(1))
      .then(runFinishes(1))
      .expect(and { allInvariants, view(1) == liveRows(s.server), s.tabs.get(1).pc == "idle" })
}
