import { Writable } from 'node:stream';

import { writeChunk, type ClientState } from '../streams.js';

test('writeChunk: writes directly when buffer is not full', () => {
  const chunks: string[] = [];
  const writable = new Writable({
    highWaterMark: 100,
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  const state: ClientState = {
    draining: false,
    queue: [],
    maxQueue: 10,
  };

  writeChunk(writable, 'hello', state);
  writeChunk(writable, 'world', state);

  expect(chunks).toEqual(['hello', 'world']);
  expect(state.draining).toBe(false);
  expect(state.queue).toEqual([]);
});

test('writeChunk(): handles backpressure and drains queue', async () => {
  const chunks: string[] = [];

  const writable = new Writable({
    highWaterMark: 1, // Very small buffer
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      // Simulate slow drain
      setTimeout(callback, 10);
    },
  });

  const state: ClientState = {
    draining: false,
    queue: [],
    maxQueue: 10,
  };

  // Write enough to fill the buffer
  writeChunk(writable, 'chunk1', state);
  writeChunk(writable, 'chunk2', state);
  writeChunk(writable, 'chunk3', state);

  // Initially, only first chunk written, rest queued
  expect(state.draining).toBe(true);
  expect(state.queue.length).toBeGreaterThan(0);

  // Wait for drain events to process
  await new Promise((resolve) => setTimeout(resolve, 100));

  // Eventually all chunks should be written
  expect(chunks).toContain('chunk1');
  expect(chunks).toContain('chunk2');
  expect(chunks).toContain('chunk3');
  expect(state.draining).toBe(false);
  expect(state.queue).toEqual([]);
});

test('writeChunk(): drops oldest chunks when queue exceeds maxQueue', () => {
  const chunks: string[] = [];
  const writable = new Writable({
    highWaterMark: 0, // Always return false
    write(chunk, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  // Override write to always return false (buffer full)
  writable.write = () => false;

  const state: ClientState = {
    draining: false,
    queue: [],
    maxQueue: 3,
  };

  // First write starts draining
  writeChunk(writable, 'chunk1', state);
  expect(state.draining).toBe(true);

  // These get queued
  writeChunk(writable, 'chunk2', state);
  writeChunk(writable, 'chunk3', state);
  writeChunk(writable, 'chunk4', state);

  expect(state.queue).toEqual(['chunk2', 'chunk3', 'chunk4']);

  // This should drop chunk2 (oldest)
  writeChunk(writable, 'chunk5', state);

  expect(state.queue).toEqual(['chunk3', 'chunk4', 'chunk5']);
  expect(state.queue.length).toBe(3);
});
