// -*- mode: Bluespec; -*-
/**
 * A model of `writeChunk()` in `@devmoods/express-extras`
 * (packages/@devmoods/express-extras/src/streams.ts): how an event stream
 * writes to a response that is slow to read, with a queue of at most
 * `maxQueue` chunks.
 *
 * Each step is one thing that can happen next in the event loop: user code
 * calls `writeChunk()`, `end()` or `destroy()`, or the stream emits `'drain'`
 * or `'close'`. `writeChunk()` and the listeners it adds run to the end in one
 * step, like in Node.
 *
 * See README.md for what is checked, and how to run it.
 */
module streams {
  // ---------------------------------------------------------------------
  // Bounds
  // ---------------------------------------------------------------------

  /** `writeChunk()` calls. Chunk `n` is the `n`th call. */
  pure val MAX_CHUNKS = 7

  /** The `maxQueue` of a run. 0 and less drop every chunk while it drains. */
  pure val MAX_QUEUES = Set(0, 1, 2, 3)

  pure val NONE = -1

  // ---------------------------------------------------------------------
  // Types
  // ---------------------------------------------------------------------

  /**
   * The `Writable`, a response in the code.
   *
   * - `status`: open, ended (`end()` was called, `writableEnded`) or
   *   destroyed
   * - `needDrain`: a `write()` returned false, and `'drain'` did not come
   *   yet. Node only emits `'drain'` when it is set, and the stream is not
   *   ending or destroyed.
   * - `closed`: `'close'` was emitted. It comes after `end()` (when the data
   *   is sent) or `destroy()`.
   * - `drainListeners`, `closeListeners`: the `flush` and `onClose`
   *   listeners that `writeChunk()` added and that are still there
   * - `written`: the chunks given to `write()`, in order
   * - `writeWhenDone`: `write()` was called on a stream that is ended or
   *   destroyed
   */
  type Stream = {
    status: str,
    needDrain: bool,
    closed: bool,
    drainListeners: int,
    closeListeners: int,
    written: List[int],
    writeWhenDone: bool,
  }

  /** The `ClientState`. */
  type Client = { draining: bool, queue: List[int], maxQueue: int }

  type State = {
    stream: Stream,
    client: Client,
    /** The chunks given to `writeChunk()` so far. */
    chunks: int,
  }

  var s: State

  pure def initialState(maxQueue: int): State = {
    stream: {
      status: "open",
      needDrain: false,
      closed: false,
      drainListeners: 0,
      closeListeners: 0,
      written: [],
      writeWhenDone: false,
    },
    client: { draining: false, queue: [], maxQueue: maxQueue },
    chunks: 0,
  }

  action init = {
    nondet maxQueue = MAX_QUEUES.oneOf()
    s' = initialState(maxQueue)
  }

  // ---------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------

  pure def isDone(st: Stream): bool = st.status != "open"

  /**
   * `writable.write(chunk)`. `full` is what it returns, negated: the buffer
   * is over its high water mark.
   */
  pure def write(st: Stream, chunk: int, full: bool): Stream = {
    ...st,
    written: st.written.append(chunk),
    writeWhenDone: st.writeWhenDone or isDone(st),
    needDrain: st.needDrain or full,
  }

  /** `onClose()`: removes `flush`, and empties the queue. */
  pure def onClose(s: State): State = {
    ...s,
    stream: { ...s.stream, drainListeners: 0 },
    client: { ...s.client, queue: [], draining: false },
  }

  pure def dropFirst(l: List[int]): List[int] = if (l.length() == 0) l else l.tail()

  // ---------------------------------------------------------------------
  // User code
  // ---------------------------------------------------------------------

  /**
   * `writeChunk(writable, chunk, state)`. `full`: `write()` returns false,
   * when it is called.
   */
  action writeChunk(full: bool): bool = all {
    s.chunks < MAX_CHUNKS,
    val chunk = s.chunks
    val s1 = { ...s, chunks: s.chunks + 1 }
    val c = s.client
    if (isDone(s.stream)) {
      s' = s1
    } else if (c.draining) {
      if (c.maxQueue <= 0) {
        s' = s1
      } else {
        val queue = if (c.queue.length() >= c.maxQueue) dropFirst(c.queue) else c.queue
        s' = { ...s1, client: { ...c, queue: queue.append(chunk) } }
      }
    } else {
      val st = write(s.stream, chunk, full)
      if (not(full)) {
        s' = { ...s1, stream: st }
      } else {
        // `once('close', onClose)` and `once('drain', flush)`
        s' = {
          ...s1,
          stream: { ...st, closeListeners: st.closeListeners + 1, drainListeners: st.drainListeners + 1 },
          client: { ...c, draining: true },
        }
      }
    },
  }

  /** `writable.end()`. */
  action end: bool = all {
    s.stream.status == "open",
    s' = { ...s, stream: { ...s.stream, status: "ended" } },
  }

  /** `writable.destroy()`, or the client went away. */
  action destroy: bool = all {
    s.stream.status != "destroyed",
    not(s.stream.closed),
    s' = { ...s, stream: { ...s.stream, status: "destroyed" } },
  }

  // ---------------------------------------------------------------------
  // Events of the stream
  // ---------------------------------------------------------------------

  /**
   * `'drain'`, and `flush()` when it listens. The loop in `flush()` writes the
   * queue in order:
   *
   * - `full`: the `write()` of the chunk at this index returns false; NONE
   *   when none does
   * - `doneAt`: before the chunk at this index, `flush()` finds the stream
   *   ended or destroyed (by a listener that ran before it, or by a
   *   `write()`), and becomes `done`; NONE when it does not
   */
  action drain(full: int, doneAt: int, done: str): bool = {
    val st0 = { ...s.stream, needDrain: false }
    val q = s.client.queue
    all {
      s.stream.needDrain,
      s.stream.status == "open",
      not(s.stream.closed),
      full == NONE or (0 <= full and full < q.length()),
      doneAt == NONE or (0 <= doneAt and doneAt <= q.length()),
      // It can only find the stream done before a chunk it gets to
      full == NONE or doneAt == NONE or doneAt <= full,
      if (s.stream.drainListeners == 0) {
        s' = { ...s, stream: st0 }
      } else {
        // `once`: the listener is removed when it is called
        val st1 = { ...st0, drainListeners: st0.drainListeners - 1 }
        if (doneAt != NONE) {
          // Writes the chunks before `doneAt`, then calls `onClose()`
          val st2 = q.slice(0, doneAt).foldl(st1, (t, chunk) => write(t, chunk, false))
          s' = onClose({ ...s, stream: { ...st2, status: done } })
        } else if (full != NONE) {
          // Writes up to `full`, which fills the buffer, and listens for
          // `'drain'` again
          val st2 = q.slice(0, full + 1).foldl(st1, (t, chunk) => write(t, chunk, chunk == q[full]))
          s' = {
            ...s,
            stream: { ...st2, drainListeners: st2.drainListeners + 1 },
            client: { ...s.client, queue: q.slice(full + 1, q.length()) },
          }
        } else {
          // Writes all, removes `onClose`, and is done draining
          val st2 = q.foldl(st1, (t, chunk) => write(t, chunk, false))
          s' = {
            ...s,
            stream: { ...st2, closeListeners: st2.closeListeners - 1 },
            client: { ...s.client, queue: [], draining: false },
          }
        }
      },
    }
  }

  /** `'close'`, and `onClose()` when it listens. */
  action close: bool = all {
    s.stream.status != "open",
    not(s.stream.closed),
    val st = { ...s.stream, closed: true }
    if (s.stream.closeListeners == 0) {
      s' = { ...s, stream: st }
    } else {
      s' = onClose({ ...s, stream: { ...st, closeListeners: 0 } })
    },
  }

  // ---------------------------------------------------------------------
  // Steps
  // ---------------------------------------------------------------------

  pure val INDEXES = Set(NONE, 0, 1, 2, 3)

  action step = any {
    nondet full = Set(true, false).oneOf()
    writeChunk(full),
    end,
    destroy,
    nondet full = INDEXES.oneOf()
    nondet doneAt = INDEXES.oneOf()
    nondet done = Set("ended", "destroyed").oneOf()
    drain(full, doneAt, done),
    close,
    s' = s,
  }

  // ---------------------------------------------------------------------
  // Properties
  // ---------------------------------------------------------------------

  /** The queue has at most `maxQueue` chunks, and none when it is 0 or less. */
  val queueBounded = s.client.queue.length() <= max(s.client.maxQueue, 0)

  pure def max(a: int, b: int): int = if (a > b) a else b

  /** `write()` is never called on a stream that is ended or destroyed. */
  val noWriteWhenDone = not(s.stream.writeWhenDone)

  /**
   * The chunks are written in the order they were given, each at most once.
   * The ones that are dropped are left out.
   */
  val inOrder = s.stream.written.indices().forall(i => i == 0 or s.stream.written[i - 1] < s.stream.written[i])

  /** The queue has chunks only while it drains. */
  val queueOnlyWhileDraining = not(s.client.draining) implies s.client.queue.length() == 0

  /**
   * While it drains, a `'drain'` or `'close'` comes, and `flush` or
   * `onClose` listens for it. So it never waits for good.
   */
  val drainingIsWoken = s.client.draining implies and {
    s.stream.closeListeners == 1,
    s.stream.status == "open" implies and { s.stream.needDrain, s.stream.drainListeners == 1 },
  }

  /**
   * At most one `flush` and one `onClose`. When it does not drain, no
   * `flush`, and `onClose` only on a stream that is done, until `'close'`
   * removes it.
   */
  val noLeakedListeners = and {
    s.stream.drainListeners <= 1,
    s.stream.closeListeners <= 1,
    not(s.client.draining) implies and {
      s.stream.drainListeners == 0,
      s.stream.closeListeners == 1 implies isDone(s.stream) and not(s.stream.closed),
    },
  }

  /** After `'close'`, the queue is empty, and it does not drain. */
  val cleanAfterClose = s.stream.closed implies and {
    s.client.queue.length() == 0,
    not(s.client.draining),
    s.stream.drainListeners == 0,
    s.stream.closeListeners == 0,
  }

  val allInvariants = and {
    queueBounded,
    noWriteWhenDone,
    inOrder,
    queueOnlyWhileDraining,
    drainingIsWoken,
    noLeakedListeners,
    cleanAfterClose,
  }
}
