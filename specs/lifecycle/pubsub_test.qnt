// -*- mode: Bluespec; -*-
/**
 * Runs of the Pub/Sub model that go through known cases step by step.
 */
module pubsub_test {
  import pubsub.* from "./pubsub"

  /** Subscribers 0 and 1 share a session that is connected. */
  action bothCreated =
    createSubscriber(0)
      .then(createSubscriber(1))
      .then(connectSettles(0, true))
      .then(createReturns(0))
      .then(createReturns(1))

  /**
   * Two subscribers share one LISTEN, and the last one closes the
   * connection.
   */
  run postgresSharesListenTest =
    initPostgres
      .then(bothCreated)
      .expect(s.sessions.keys() == Set(0) and allInvariants)
      .then(subscribeStart(0, [0]))
      .then(subscribeStart(1, [1, 0]))
      .then(commandReturns(0, "ok"))
      .then(postgresResumes(0))
      .then(commandReturns(0, "ok"))
      .then(postgresResumes(1))
      .expect(s.cmds.keys().size() == 2 and s.subs.get(1).call.waiting == Set(0))
      .then(postgresResumes(1))
      .expect(and { allInvariants, s.subs.get(1).subscribed == Set(0, 1) })
      .then(userClose(0))
      .expect(s.sessions.get(0).channels.keys() == Set(0, 1))
      .then(userClose(1))
      .expect(and {
        allInvariants,
        s.sessions.get(0).closed,
        s.sessions.get(0).conn == "ended",
        s.current == NONE,
      })

  /** The last subscriber of a channel leaves, and another one listens to it again. */
  run unlistenThenListenTest =
    initPostgres
      .then(bothCreated)
      .then(subscribeStart(0, [0]))
      .then(commandReturns(0, "ok"))
      .then(postgresResumes(0))
      .then(subscribeStart(1, [1]))
      .then(commandReturns(0, "ok"))
      .then(postgresResumes(1))
      .then(userClose(0))
      .expect(s.sessions.get(0).queue.length() == 1)
      .then(subscribeStart(1, [0]))
      .expect(and { allInvariants, s.sessions.get(0).queue.length() == 2 })
      .then(commandReturns(0, "ok"))
      .then(commandReturns(0, "ok"))
      .then(postgresResumes(1))
      .expect(and { allInvariants, s.sessions.get(0).wire == Set(0, 1) })

  /**
   * A refused SUBSCRIBE closes the subscriber that waits for it, with a
   * rejected `subscribe()`. The next one sends SUBSCRIBE again.
   */
  run refusedListenTest =
    initRedis
      .then(bothCreated)
      .then(subscribeStart(1, [1]))
      .then(commandReturns(0, "ok"))
      .then(redisResumes(1))
      .then(subscribeStart(0, [0]))
      .then(commandReturns(0, "serverError"))
      .then(redisResumes(0))
      .expect(and { allInvariants, s.subs.get(0).rejected, s.subs.get(0).closed })
      .then(subscribeStart(1, [0]))
      .then(commandReturns(0, "ok"))
      .then(commandReturns(0, "ok"))
      .then(redisResumes(1))
      .expect(and {
        allInvariants,
        s.subs.get(1).subscribed == Set(0, 1),
        s.sessions.get(0).wire == Set(0, 1),
      })

  /**
   * Postgres: a failed connect closes the session without an error. Redis:
   * with the error, so the subscriber also gets `onError`. In both,
   * `createSubscriber()` rejects.
   */
  run failedConnectTest =
    initPostgres
      .then(createSubscriber(0))
      .then(connectSettles(0, false))
      .then(createReturns(0))
      .expect(and { allInvariants, s.subs.get(0).created == "rejected", s.subs.get(0).onErrors == 0 })
      .then(initRedis)
      .then(createSubscriber(0))
      .then(connectSettles(0, false))
      .then(createReturns(0))
      .expect(and { allInvariants, s.subs.get(0).created == "rejected", s.subs.get(0).onErrors == 1 })

  /**
   * `backend.close()` while it connects. Postgres ends the client when it
   * has connected. A Redis connect that resolves after `destroy()` gives a
   * subscriber that is closed, and got `onError`.
   */
  run closeWhileConnectingTest =
    initPostgres
      .then(createSubscriber(0))
      .then(backendClose)
      .then(connectSettles(0, true))
      .then(createReturns(0))
      .expect(and {
        allInvariants,
        s.sessions.get(0).conn == "ended",
        s.subs.get(0).created == "rejected",
      })
      .then(initRedis)
      .then(createSubscriber(0))
      .then(backendClose)
      .then(connectSettles(0, true))
      .then(createReturns(0))
      .expect(and {
        allInvariants,
        s.sessions.get(0).conn == "ended",
        s.subs.get(0).created == "resolved",
        s.subs.get(0).onErrors == 1,
      })
      .then(subscribeStart(0, [0]))
      .expect(s.subs.get(0).rejected)

  /**
   * The connection fails: every subscriber gets `onError` once, and the
   * session is gone.
   */
  run connectionFailsTest =
    initRedis
      .then(bothCreated)
      .then(subscribeStart(0, [0, 1]))
      .then(connectionFails(0))
      .then(redisResumes(0))
      .expect(and {
        allInvariants,
        s.subs.get(0).onErrors == 1,
        s.subs.get(1).onErrors == 1,
        s.subs.get(0).rejected,
        s.current == NONE,
      })

  /**
   * `subscribe([])`: Postgres resolves at once, and Redis after an empty
   * `Promise.all()`. Neither sends a command.
   */
  run subscribeNoChannelsTest =
    initPostgres
      .then(bothCreated)
      .then(subscribeStart(0, []))
      .expect(and { allInvariants, not(s.subs.get(0).call.active), s.cmds == Map() })
      .then(initRedis)
      .then(bothCreated)
      .then(subscribeStart(0, []))
      .expect(s.subs.get(0).call.active)
      .then(redisResumes(0))
      .expect(and { allInvariants, not(s.subs.get(0).call.active), s.cmds == Map() })
}
