import { type Writable } from 'node:stream';

export interface ClientState {
  draining: boolean;
  queue: string[];
  maxQueue: number;
}

export function writeChunk(
  writable: Writable,
  chunk: string,
  state: ClientState,
) {
  // If we're already draining, just enqueue.
  if (state.draining) {
    if (state.queue.length >= state.maxQueue) {
      // Queue entries are atomic: callers should enqueue complete protocol units.
      state.queue.shift();
    }
    state.queue.push(chunk);
    return;
  }

  if (writable.write(chunk)) {
    return;
  }

  // Buffer is full — start draining
  state.draining = true;

  const flush = () => {
    while (state.queue.length) {
      const next = state.queue.shift()!;
      /* v8 ignore next -- @preserve */
      if (!writable.write(next)) {
        state.draining = true;
        writable.once('drain', flush);
        return;
      }
    }
    state.draining = false;
  };

  writable.once('drain', flush);
}
