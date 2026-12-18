// -*- mode: Bluespec; -*-
/**
 * Runs of the real code, checked against the model of the Pub/Sub
 * sessions. A test with PUBSUB_TRACE_DIR set writes each step of every
 * `RedisEventStreamBackend` and `PostgresEventStreamBackend` (see
 * `pubsubTraceChannel` in channels.ts), and check-traces.ts turns each
 * backend into a run of the steps below. Each step must be one the model
 * can take, and the state of the code before each step must be the state
 * of the model.
 *
 * See README.md.
 */
module pubsub_traces {
  import pubsub.* from "./pubsub"

  /**
   * The state of the code before a step (`PubsubTraceState`): the backend,
   * and its open session. check-traces.ts numbers the channels.
   */
  type CodeState = {
    closed: bool,
    session: int,
    subscribers: Set[int],
    channels: int -> Set[int],
    listens: Set[int],
    commands: int,
  }

  /** The model is in the same state as the code. */
  pure def agrees(st: State, c: CodeState): bool = and {
    st.backendClosed == c.closed,
    st.current == c.session,
    if (st.current == NONE) and {
      c.subscribers == Set(),
      c.channels == Map(),
      c.listens == Set(),
      c.commands == 0,
    } else {
      val ss = st.sessions.get(st.current)
      and {
        ss.subscribers == c.subscribers,
        ss.channels == c.channels,
        ss.listens.keys() == c.listens,
        st.cmds.keys().filter(n => st.cmds.get(n).session == st.current).size() == c.commands,
      }
    },
  }

  /**
   * The model agrees with the code, and every property holds. A step that
   * changes nothing, so a failed check is on a line of its own.
   */
  action stepCheck(c: CodeState): bool = all { agrees(s, c), allInvariants, s' = s }

  /** Prints the state of the model. check-traces.ts uses it on a failure. */
  val printModel: bool = q::debug("model", s) == s

  /**
   * A backend, with the subscribers 0 to `subscribers - 1`. A test can do
   * more than the bounds of the model checker.
   */
  action stepInit(backend: str, subscribers: int): bool = s' = initialState({
    backend: backend,
    subscribers: 0.to(subscribers - 1),
    maxCalls: 1000,
    maxFaults: 1000,
    maxSessions: 1000,
  })

  // The steps (`PubsubTraceStep`), one by one

  /** The code and the model number the subscribers in the same order. */
  action stepCreateSubscriber(x: int): bool = createSubscriber(x)

  action stepCreateReturns(x: int): bool = createReturns(x)

  action stepSubscribe(x: int, channels: List[int]): bool = subscribeStart(x, channels)

  action stepResumes(x: int): bool = if (isPostgres(s)) postgresResumes(x) else redisResumes(x)

  /** `close()` again does nothing. The model calls it once. */
  action stepClose(x: int): bool = if (s.subs.get(x).userClosed) s' = s else userClose(x)

  /** `backend.close()` again does nothing. The model calls it once. */
  action stepBackendClose: bool = if (s.backendClosed) s' = s else backendClose

  action stepConnectSettles(id: int, ok: bool): bool = connectSettles(id, ok)

  action stepConnectionFails(id: int): bool = connectionFails(id)

  /**
   * The command at the head of the queue returns. It is the one the code
   * says: the server answers in the order the commands were sent.
   */
  action stepCommandReturns(id: int, kind: str, channel: int, outcome: str): bool = {
    val ss = s.sessions.get(id)
    all {
      ss.queue.length() > 0,
      s.cmds.get(ss.queue.head()).kind == kind,
      s.cmds.get(ss.queue.head()).channel == channel,
      commandReturns(id, outcome),
    }
  }
}
