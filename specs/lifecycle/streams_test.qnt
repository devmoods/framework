// -*- mode: Bluespec; -*-
/**
 * Runs of the `writeChunk()` model that go through known cases step by step.
 */
module streams_test {
  import streams.* from "./streams"

  action initQueue(maxQueue: int): bool = s' = initialState(maxQueue)

  /** The buffer fills, the chunks wait, and `'drain'` writes them in order. */
  run drainWritesQueueTest =
    initQueue(2)
      .then(writeChunk(true))
      .expect(and { allInvariants, s.client.draining, s.stream.written == [0] })
      .then(writeChunk(false))
      .then(writeChunk(false))
      .expect(s.client.queue == [1, 2])
      .then(drain(NONE, NONE, "ended"))
      .expect(and {
        allInvariants,
        not(s.client.draining),
        s.stream.written == [0, 1, 2],
        s.stream.closeListeners == 0,
      })

  /** A full queue drops its oldest chunk. */
  run dropsOldestTest =
    initQueue(2)
      .then(writeChunk(true))
      .then(writeChunk(false))
      .then(writeChunk(false))
      .then(writeChunk(false))
      .expect(and { allInvariants, s.client.queue == [2, 3] })
      .then(drain(NONE, NONE, "ended"))
      .expect(s.stream.written == [0, 2, 3])

  /** With `maxQueue` 0, a chunk is dropped while it drains. */
  run zeroQueueTest =
    initQueue(0)
      .then(writeChunk(true))
      .then(writeChunk(false))
      .expect(and { allInvariants, s.client.queue == [] })
      .then(drain(NONE, NONE, "ended"))
      .then(writeChunk(false))
      .expect(and { allInvariants, s.stream.written == [0, 2] })

  /** The buffer fills again while it flushes: it waits for the next `'drain'`. */
  run fullAgainTest =
    initQueue(2)
      .then(writeChunk(true))
      .then(writeChunk(false))
      .then(writeChunk(false))
      .then(drain(0, NONE, "ended"))
      .expect(and {
        allInvariants,
        s.client.draining,
        s.client.queue == [2],
        s.stream.drainListeners == 1,
      })
      .then(drain(NONE, NONE, "ended"))
      .expect(and { allInvariants, not(s.client.draining), s.stream.written == [0, 1, 2] })

  /** `'close'` while it drains empties the queue, and nothing is written. */
  run closeWhileDrainingTest =
    initQueue(2)
      .then(writeChunk(true))
      .then(writeChunk(false))
      .then(destroy)
      .then(writeChunk(false))
      .expect(s.client.queue == [1])
      .then(close)
      .expect(and {
        allInvariants,
        s.client.queue == [],
        not(s.client.draining),
        s.stream.written == [0],
      })

  /**
   * `flush()` finds the stream ended halfway: it empties the queue, and
   * `onClose` waits for `'close'`.
   */
  run endedWhileFlushingTest =
    initQueue(2)
      .then(writeChunk(true))
      .then(writeChunk(false))
      .then(writeChunk(false))
      .then(drain(NONE, 1, "ended"))
      .expect(and {
        allInvariants,
        s.stream.written == [0, 1],
        s.client.queue == [],
        s.stream.closeListeners == 1,
      })
      .then(close)
      .expect(and { allInvariants, s.stream.closeListeners == 0 })
}
