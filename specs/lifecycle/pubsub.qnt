// -*- mode: Bluespec; -*-
/**
 * A model of the shared Pub/Sub sessions in `@devmoods/express-extras`
 * (packages/@devmoods/express-extras/src/channels.ts):
 * `PostgresListenSession` with `PostgresEventStreamBackend`, and
 * `RedisSubscribeSession` with `RedisEventStreamBackend`. All subscribers of
 * a backend share one connection, open while any of them is open.
 *
 * Each step is one thing that can happen next in the event loop: user code
 * calls `createSubscriber()`, `subscribe()`, `close()` or `backend.close()`,
 * a promise it awaits settles and its code goes on, the connection connects,
 * a `LISTEN` or `SUBSCRIBE` command returns, or the connection fails.
 *
 * The two backends differ in a few places, see `bounds.backend`.
 *
 * See README.md for what is checked, and how to run it.
 */
module pubsub {
  // ---------------------------------------------------------------------
  // Bounds
  // ---------------------------------------------------------------------

  type Bounds = {
    /** "postgres" or "redis". */
    backend: str,
    /** One `createSubscriber()` call each. */
    subscribers: Set[int],
    /** `subscribe()` calls of each subscriber, one at a time. */
    maxCalls: int,
    /** Failed connects, connection errors, and failed commands. */
    maxFaults: int,
    /** Shared sessions, and so connections. */
    maxSessions: int,
  }

  /** The channels. */
  pure val CHANNELS = Set(0, 1)

  /** The channels of a `subscribe()` call, in order. */
  pure val CALLS = Set([], [0], [1], [0, 1], [1, 0])

  pure val NONE = -1

  /** For random runs. */
  pure val POSTGRES_SIMULATION: Bounds =
    { backend: "postgres", subscribers: Set(0, 1, 2), maxCalls: 2, maxFaults: 2, maxSessions: 3 }

  pure val REDIS_SIMULATION: Bounds = { ...POSTGRES_SIMULATION, backend: "redis" }

  /** For TLC, which checks every state, so they are smaller. */
  pure val POSTGRES_TLC: Bounds =
    { backend: "postgres", subscribers: Set(0, 1), maxCalls: 2, maxFaults: 2, maxSessions: 2 }

  pure val REDIS_TLC: Bounds = { ...POSTGRES_TLC, backend: "redis" }

  // ---------------------------------------------------------------------
  // Types
  // ---------------------------------------------------------------------

  /**
   * A `LISTEN` or `UNLISTEN` query (Postgres), or a `SUBSCRIBE` or
   * `UNSUBSCRIBE` command (Redis): kind listen or unlisten. Status pending,
   * ok or failed.
   */
  type Cmd = { session: int, kind: str, channel: int, status: str }

  /**
   * One `PostgresListenSession` or `RedisSubscribeSession`, and its
   * connection.
   *
   * - `conn`: connecting, up, or ended
   * - `ready`: the `ready` promise: pending, ok or rejected
   * - `channels`: the `channels` map: channel -> subscribers
   * - `listens`: the `listens` (Postgres) or `subscribes` (Redis) map:
   *   channel -> the command its subscribers wait for
   * - `wire`: the channels the server listens to on this connection
   * - `queue`: the commands sent and not answered, in order. Postgres and
   *   node-redis answer them in the order they were sent.
   */
  type Session = {
    conn: str,
    ready: str,
    closed: bool,
    subscribers: Set[int],
    channels: int -> Set[int],
    listens: int -> int,
    wire: Set[int],
    queue: List[int],
  }

  /**
   * A `subscribe()` call that waits. `todo` (Postgres): the channels it
   * did not get to yet. `waiting`: the commands it waits for.
   */
  type Call = {
    active: bool,
    todo: List[int],
    waiting: Set[int],
    channels: Set[int],
  }

  /**
   * One subscriber, from one `createSubscriber()` call.
   *
   * - `created`: the promise of `createSubscriber()`: none (not called),
   *   pending, resolved or rejected
   * - `closed`, `channels`: `closed` and the `subscriptions` of the
   *   `SharedSubscriber`
   * - `userClosed`: the user called `close()`
   * - `onErrors`: calls of `onError`
   * - `subscribed`: the channels of the `subscribe()` calls that resolved
   * - `rejected`: a `subscribe()` call rejected
   */
  type Sub = {
    created: str,
    session: int,
    closed: bool,
    channels: Set[int],
    userClosed: bool,
    onErrors: int,
    calls: int,
    call: Call,
    subscribed: Set[int],
    rejected: bool,
  }

  type State = {
    bounds: Bounds,
    sessions: int -> Session,
    /** `backend.session`. */
    current: int,
    backendClosed: bool,
    subs: int -> Sub,
    cmds: int -> Cmd,
    faults: int,
  }

  pure val noCall: Call = { active: false, todo: [], waiting: Set(), channels: Set() }

  pure val newSub: Sub = {
    created: "none",
    session: NONE,
    closed: false,
    channels: Set(),
    userClosed: false,
    onErrors: 0,
    calls: 0,
    call: noCall,
    subscribed: Set(),
    rejected: false,
  }

  pure val newSession: Session = {
    conn: "connecting",
    ready: "pending",
    closed: false,
    subscribers: Set(),
    channels: Map(),
    listens: Map(),
    wire: Set(),
    queue: [],
  }

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------

  pure def isPostgres(s: State): bool = s.bounds.backend == "postgres"

  pure def setSession(s: State, id: int, ss: Session): State =
    { ...s, sessions: s.sessions.set(id, ss) }

  pure def setSub(s: State, x: int, sub: Sub): State = { ...s, subs: s.subs.set(x, sub) }

  pure def without(m: int -> a, k: int): int -> a = m.keys().exclude(Set(k)).mapBy(i => m.get(i))

  pure def toSet(l: List[int]): Set[int] = l.foldl(Set(), (acc, c) => acc.union(Set(c)))

  /** Sends a command on the connection of the session. */
  pure def send(s: State, id: int, kind: str, c: int): State = {
    val n = s.cmds.keys().size()
    val ss = s.sessions.get(id)
    {
      ...setSession(s, id, { ...ss, queue: ss.queue.append(n) }),
      cmds: s.cmds.put(n, { session: id, kind: kind, channel: c, status: "pending" }),
    }
  }

  /**
   * `client.end()` (Postgres), `connection.close()` or `destroy()` (Redis):
   * the commands that were not answered fail.
   */
  pure def endConn(s: State, id: int): State = {
    val ss = s.sessions.get(id)
    val cmds = ss.queue.foldl(s.cmds, (m, n) => m.set(n, { ...m.get(n), status: "failed" }))
    { ...setSession(s, id, { ...ss, conn: "ended", queue: [] }), cmds: cmds }
  }

  /** The channels the server listens to when the commands sent are done. */
  pure def projectedWire(s: State, ss: Session): Set[int] =
    ss.queue.foldl(ss.wire, (w, n) => {
      val cmd = s.cmds.get(n)
      if (cmd.kind == "listen") w.union(Set(cmd.channel)) else w.exclude(Set(cmd.channel))
    })

  // ---------------------------------------------------------------------
  // The session: the same code in both backends
  // ---------------------------------------------------------------------

  /**
   * `removeSubscriber()`, without the `close()` at the end. The last
   * subscriber of a channel sends `UNLISTEN`, unless it is the last one of
   * the session, which closes the connection.
   */
  pure def removeOne(s: State, x: int, err: bool): State = {
    val sub = s.subs.get(x)
    if (sub.closed) s else {
      val id = sub.session
      val ss0 = s.sessions.get(id)
      val s1 = setSession(s, id, { ...ss0, subscribers: ss0.subscribers.exclude(Set(x)) })
      val s2 = sub.channels.fold(s1, (t, c) => {
        val ss = t.sessions.get(id)
        val left = ss.channels.get(c).exclude(Set(x))
        if (left.size() > 0) setSession(t, id, { ...ss, channels: ss.channels.set(c, left) })
        else {
          val t1 = setSession(t, id, {
            ...ss,
            channels: without(ss.channels, c),
            listens: without(ss.listens, c),
          })
          if (not(ss.closed) and ss.subscribers.size() > 0) send(t1, id, "unlisten", c) else t1
        }
      })
      setSub(s2, x, {
        ...sub,
        closed: true,
        channels: Set(),
        onErrors: sub.onErrors + (if (err) 1 else 0),
      })
    }
  }

  /**
   * `close(error)`: `onClose()` clears `backend.session`, every subscriber
   * is removed, and gets `onError` with an error, and the connection is
   * closed when it is there.
   */
  pure def closeSession(s: State, id: int, err: bool): State = {
    val ss = s.sessions.get(id)
    if (ss.closed) s else {
      val s1 = { ...setSession(s, id, { ...ss, closed: true }), current: NONE }
      val s2 = ss.subscribers.fold(s1, (t, x) => removeOne(t, x, err))
      if (ss.conn == "up") endConn(s2, id) else s2
    }
  }

  /** `removeSubscriber()`: the last subscriber closes the session. */
  pure def removeSubscriber(s: State, x: int, err: bool): State =
    if (s.subs.get(x).closed) s else {
      val id = s.subs.get(x).session
      val s1 = removeOne(s, x, err)
      val ss = s1.sessions.get(id)
      if (not(ss.closed) and ss.subscribers.size() == 0) closeSession(s1, id, false) else s1
    }

  /**
   * The subscriber listens to channel `c`: it is added to `channels`, and
   * it shares the `LISTEN` of the channel, or sends one.
   */
  pure def register(s: State, id: int, x: int, c: int): State = {
    val ss = s.sessions.get(id)
    val listeners = if (ss.channels.keys().contains(c)) ss.channels.get(c) else Set()
    val s1 = setSession(s, id, { ...ss, channels: ss.channels.put(c, listeners.union(Set(x))) })
    if (ss.listens.keys().contains(c)) s1 else {
      val n = s1.cmds.keys().size()
      val s2 = send(s1, id, "listen", c)
      val ss2 = s2.sessions.get(id)
      setSession(s2, id, { ...ss2, listens: ss2.listens.put(c, n) })
    }
  }

  /** Postgres: the loop of `subscribe()` takes the next channel, and awaits its `LISTEN`. */
  pure def postgresNext(s: State, x: int): State = {
    val sub = s.subs.get(x)
    val c = sub.call.todo.head()
    val s1 = register(s, sub.session, x, c)
    setSub(s1, x, {
      ...sub,
      channels: sub.channels.union(Set(c)),
      call: {
        ...sub.call,
        todo: sub.call.todo.tail(),
        waiting: Set(s1.sessions.get(sub.session).listens.get(c)),
      },
    })
  }

  /** Redis: `subscribe()` takes all the channels, and awaits all their `SUBSCRIBE`s. */
  pure def redisAll(s: State, x: int): State = {
    val sub = s.subs.get(x)
    val s1 = sub.call.channels.fold(s, (t, c) => register(t, sub.session, x, c))
    val listens = s1.sessions.get(sub.session).listens
    setSub(s1, x, {
      ...sub,
      channels: sub.channels.union(sub.call.channels),
      call: { ...sub.call, waiting: sub.call.channels.map(c => listens.get(c)) },
    })
  }

  // ---------------------------------------------------------------------
  // State and initial state
  // ---------------------------------------------------------------------

  var s: State

  pure def initialState(bounds: Bounds): State = {
    bounds: bounds,
    sessions: Map(),
    current: NONE,
    backendClosed: false,
    subs: bounds.subscribers.mapBy(_ => newSub),
    cmds: Map(),
    faults: 0,
  }

  action init = s' = initialState(POSTGRES_SIMULATION)

  /** For `quint run`: either backend. */
  action simulationInit = {
    nondet bounds = Set(POSTGRES_SIMULATION, REDIS_SIMULATION).oneOf()
    s' = initialState(bounds)
  }

  /** For TLC. */
  action initPostgres = s' = initialState(POSTGRES_TLC)

  action initRedis = s' = initialState(REDIS_TLC)

  // ---------------------------------------------------------------------
  // User code
  // ---------------------------------------------------------------------

  /**
   * `backend.createSubscriber()`: it rejects when the backend is closed.
   * Otherwise it opens a session when there is none, adds the subscriber
   * to it, and awaits `ready`.
   */
  action createSubscriber(x: int): bool = all {
    s.subs.get(x).created == "none",
    if (s.backendClosed) {
      s' = setSub(s, x, { ...newSub, created: "rejected", closed: true })
    } else if (s.current != NONE) {
      val ss = s.sessions.get(s.current)
      s' = setSub(
        setSession(s, s.current, { ...ss, subscribers: ss.subscribers.union(Set(x)) }),
        x,
        { ...newSub, created: "pending", session: s.current },
      )
    } else all {
      s.sessions.keys().size() < s.bounds.maxSessions,
      val id = s.sessions.keys().size()
      s' = {
        ...setSub(s, x, { ...newSub, created: "pending", session: id }),
        sessions: s.sessions.put(id, { ...newSession, subscribers: Set(x) }),
        current: id,
      },
    },
  }

  /** `await session.ready` in `createSubscriber()` goes on. */
  action createReturns(x: int): bool = {
    val sub = s.subs.get(x)
    all {
      sub.created == "pending",
      s.sessions.get(sub.session).ready != "pending",
      val ok = s.sessions.get(sub.session).ready == "ok"
      s' = setSub(s, x, { ...sub, created: if (ok) "resolved" else "rejected" }),
    }
  }

  /**
   * `subscribe(channels)`. It rejects at once when the subscriber is
   * closed. Postgres takes the channels one at a time, and Redis all of
   * them. With no channels, Postgres resolves at once, and Redis awaits an
   * empty `Promise.all()`.
   */
  action subscribeStart(x: int, channels: List[int]): bool = {
    val sub = s.subs.get(x)
    all {
      sub.created == "resolved",
      not(sub.call.active),
      sub.calls < s.bounds.maxCalls,
      val sub1 = { ...sub, calls: sub.calls + 1 }
      if (sub.closed) s' = setSub(s, x, { ...sub1, rejected: true })
      else if (isPostgres(s) and channels.length() == 0) s' = setSub(s, x, sub1)
      else {
        val call = { active: true, todo: channels, waiting: Set(), channels: toSet(channels) }
        val s1 = setSub(s, x, { ...sub1, call: call })
        s' = if (isPostgres(s)) postgresNext(s1, x) else redisAll(s1, x)
      },
    }
  }

  /**
   * Postgres: the `LISTEN` that `subscribe()` awaits settled. When it
   * worked and the subscriber is open, the loop goes on. Otherwise the
   * subscriber is removed, and the call rejects.
   */
  action postgresResumes(x: int): bool = {
    val sub = s.subs.get(x)
    all {
      isPostgres(s),
      sub.call.active,
      sub.call.waiting.forall(n => s.cmds.get(n).status != "pending"),
      val ok = sub.call.waiting.forall(n => s.cmds.get(n).status == "ok")
      if (ok and not(sub.closed)) {
        if (sub.call.todo.length() == 0)
          s' = setSub(s, x, { ...sub, call: noCall, subscribed: sub.subscribed.union(sub.call.channels) })
        else
          s' = postgresNext(s, x)
      } else {
        val s1 = removeSubscriber(s, x, false)
        s' = setSub(s1, x, { ...s1.subs.get(x), call: noCall, rejected: true })
      },
    }
  }

  /**
   * Redis: `Promise.all()` of the `SUBSCRIBE`s settled: one failed, or all
   * worked. On a failure an open subscriber is removed. The call rejects
   * when the subscriber is closed.
   */
  action redisResumes(x: int): bool = {
    val sub = s.subs.get(x)
    val statuses = sub.call.waiting.map(n => s.cmds.get(n).status)
    all {
      not(isPostgres(s)),
      sub.call.active,
      statuses.contains("failed") or statuses.forall(st => st == "ok"),
      if (statuses.contains("failed") or sub.closed) {
        val s1 = removeSubscriber(s, x, false)
        s' = setSub(s1, x, { ...s1.subs.get(x), call: noCall, rejected: true })
      } else {
        s' = setSub(s, x, { ...sub, call: noCall, subscribed: sub.subscribed.union(sub.call.channels) })
      },
    }
  }

  /** The `close()` of a subscriber. */
  action userClose(x: int): bool = {
    val sub = s.subs.get(x)
    all {
      sub.created == "resolved",
      not(sub.userClosed),
      s' = removeSubscriber(setSub(s, x, { ...sub, userClosed: true }), x, false),
    }
  }

  /** `backend.close()`: the session closes with an error. */
  action backendClose: bool = all {
    not(s.backendClosed),
    val s1 = { ...s, backendClosed: true }
    s' = if (s.current == NONE) s1 else closeSession(s1, s.current, true),
  }

  // ---------------------------------------------------------------------
  // The connection
  // ---------------------------------------------------------------------

  /**
   * The connect of a session settles. A failed connect is a fault, unless
   * the session closed (Redis: `destroy()`).
   *
   * Postgres: a client that connects after the session closed is ended,
   * and `ready` rejects. A failed connect closes the session without an
   * error, so the subscribers get no `onError`.
   *
   * Redis: the session does not check if it closed. A failed connect
   * closes the session with the error, so the subscribers get `onError`.
   */
  action connectSettles(id: int, ok: bool): bool = {
    val ss = s.sessions.get(id)
    all {
      ss.conn == "connecting",
      ok or ss.closed or s.faults < s.bounds.maxFaults,
      val s1 = { ...s, faults: s.faults + (if (ok or ss.closed) 0 else 1) }
      if (ok) {
        val conn = if (ss.closed) "ended" else "up"
        val ready = if (ss.closed and isPostgres(s)) "rejected" else "ok"
        s' = setSession(s1, id, { ...ss, conn: conn, ready: ready })
      } else {
        val s2 = setSession(s1, id, { ...ss, conn: "ended", ready: "rejected" })
        s' = closeSession(s2, id, not(isPostgres(s)))
      },
    }
  }

  /**
   * The connection fails, or ends: an `'error'` or `'end'` event
   * (Postgres), or an `'error'` event (Redis). Postgres listens to them
   * when it has connected, and Redis at once. Both stop after `close()`.
   */
  action connectionFails(id: int): bool = {
    val ss = s.sessions.get(id)
    all {
      s.faults < s.bounds.maxFaults,
      not(ss.closed),
      if (isPostgres(s)) ss.conn == "up" else ss.conn != "ended",
      s' = closeSession({ ...s, faults: s.faults + 1 }, id, true),
    }
  }

  /**
   * The first command on the connection returns: ok, serverError (a
   * `LISTEN` or `SUBSCRIBE` that the server refused; the session goes on),
   * or clientError (Postgres: the query failed on the client, like a
   * timeout, and `query()` closes the session). For Redis a failure on the
   * client is `connectionFails`.
   */
  action commandReturns(id: int, outcome: str): bool = {
    val ss = s.sessions.get(id)
    all {
      ss.conn == "up",
      ss.queue.length() > 0,
      val n = ss.queue.head()
      val cmd = s.cmds.get(n)
      val ss1 = { ...ss, queue: ss.queue.tail() }
      if (outcome == "ok") {
        val wire = if (cmd.kind == "listen") ss.wire.union(Set(cmd.channel)) else ss.wire.exclude(Set(cmd.channel))
        s' = { ...setSession(s, id, { ...ss1, wire: wire }), cmds: s.cmds.set(n, { ...cmd, status: "ok" }) }
      } else all {
        s.faults < s.bounds.maxFaults,
        if (outcome == "serverError") cmd.kind == "listen" else isPostgres(s),
        val s1 = {
          ...setSession(s, id, ss1),
          cmds: s.cmds.set(n, { ...cmd, status: "failed" }),
          faults: s.faults + 1,
        }
        s' = if (outcome == "clientError") closeSession(s1, id, true) else s1,
      },
    }
  }

  // ---------------------------------------------------------------------
  // Steps
  // ---------------------------------------------------------------------

  action subscriberStep = {
    nondet x = s.subs.keys().oneOf()
    nondet channels = CALLS.oneOf()
    any {
      createSubscriber(x),
      createReturns(x),
      subscribeStart(x, channels),
      postgresResumes(x),
      redisResumes(x),
      userClose(x),
    }
  }

  action connectionStep = all {
    s.sessions.keys().size() > 0,
    {
      nondet id = s.sessions.keys().oneOf()
      nondet ok = Set(true, false).oneOf()
      nondet outcome = Set("ok", "serverError", "clientError").oneOf()
      any {
        connectSettles(id, ok),
        connectionFails(id),
        commandReturns(id, outcome),
      }
    },
  }

  /** Nothing more happens. TLC needs a step in every state. */
  action done = s' = s

  action step = any { subscriberStep, connectionStep, backendClose, done }

  // ---------------------------------------------------------------------
  // Properties
  // ---------------------------------------------------------------------

  pure def openSessions(s: State): Set[int] =
    s.sessions.keys().filter(id => not(s.sessions.get(id).closed))

  /** At most one session is open, and it is `backend.session`. */
  val oneOpenSession =
    if (s.current == NONE) openSessions(s) == Set() else openSessions(s) == Set(s.current)

  /** An open session has a subscriber. */
  val openSessionHasSubscribers =
    openSessions(s).forall(id => s.sessions.get(id).subscribers.size() > 0)

  /**
   * No leaked connections: the connection of a closed session is closed.
   * One that still connects is closed when it has connected.
   */
  val noLeakedConnections = s.sessions.keys().forall(id => {
    val ss = s.sessions.get(id)
    ss.closed implies ss.conn != "up"
  })

  /**
   * The maps of a session match its subscribers: `channels` has the open
   * subscribers of each channel, every channel there has its `LISTEN`, and
   * a closed subscriber has no channels.
   */
  val channelsMatchSubscribers = and {
    s.sessions.keys().forall(id => {
      val ss = s.sessions.get(id)
      and {
        ss.listens.keys() == ss.channels.keys(),
        ss.channels.keys().forall(c => and {
          ss.channels.get(c).size() > 0,
          ss.channels.get(c).forall(x => ss.subscribers.contains(x) and s.subs.get(x).channels.contains(c)),
        }),
        ss.subscribers.forall(x => {
          val sub = s.subs.get(x)
          not(sub.closed) and sub.session == id
            and sub.channels.forall(c => ss.channels.keys().contains(c) and ss.channels.get(c).contains(x))
        }),
      }
    }),
    s.subs.keys().forall(x => {
      val sub = s.subs.get(x)
      if (sub.closed) sub.channels == Set()
      else sub.created == "none" or s.sessions.get(sub.session).subscribers.contains(x)
    }),
  }

  /**
   * No orphaned subscriptions: when the commands sent are done, the server
   * only listens to channels that an open subscriber of the session has.
   */
  val noOrphanedListens = openSessions(s).forall(id => {
    val ss = s.sessions.get(id)
    ss.conn == "up" implies projectedWire(s, ss).subseteq(ss.channels.keys())
  })

  /**
   * No lost messages: when `subscribe()` resolved, and the subscriber is
   * open, the server listens to the channel, and goes on listening.
   */
  val subscribedIsListening = s.subs.keys().forall(x => {
    val sub = s.subs.get(x)
    not(sub.closed) implies sub.subscribed.forall(c => {
      val ss = s.sessions.get(sub.session)
      ss.conn == "up" and ss.wire.contains(c) and projectedWire(s, ss).contains(c)
    })
  })

  /** A subscriber that `createSubscriber()` gave, and that is open, has a connection. */
  val openSubscriberIsConnected = s.subs.keys().forall(x => {
    val sub = s.subs.get(x)
    (sub.created == "resolved" and not(sub.closed)) implies s.sessions.get(sub.session).conn == "up"
  })

  /** `onError` is called at most once, and only for a closed subscriber. */
  val errorAtMostOnce = s.subs.keys().forall(x => {
    val sub = s.subs.get(x)
    sub.onErrors <= 1 and (sub.onErrors == 1 implies sub.closed)
  })

  /**
   * A subscriber that `createSubscriber()` gave, and that the user did not
   * close, is only closed with `onError`, or a `subscribe()` that rejects.
   * So an event stream never waits on a subscription that is gone.
   */
  val toldWhenLost = s.subs.keys().forall(x => {
    val sub = s.subs.get(x)
    (sub.created == "resolved" and sub.closed and not(sub.userClosed))
      implies (sub.onErrors == 1 or sub.rejected)
  })

  /** A `createSubscriber()` that rejected leaves no open subscriber. */
  val rejectedIsClosed = s.subs.keys().forall(x => {
    val sub = s.subs.get(x)
    sub.created == "rejected" implies sub.closed
  })

  val allInvariants = and {
    oneOpenSession,
    openSessionHasSubscribers,
    noLeakedConnections,
    channelsMatchSubscribers,
    noOrphanedListens,
    subscribedIsListening,
    openSubscriberIsConnected,
    errorAtMostOnce,
    toldWhenLost,
    rejectedIsClosed,
  }
}
