import { type } from 'arktype';

import {
  createEventStream,
  type EventStreamBackend,
  MemoryEventStreamBackend,
} from '../channels.js';
import { requestContext } from '../context.js';
import { delay } from '../utils.js';

const schema = type({ 'id?': 'string', text: 'string' });

const setup = (
  backend: EventStreamBackend = new MemoryEventStreamBackend(),
  heartbeatInterval?: number,
) => ({
  backend,
  stream: createEventStream<'news', typeof schema>(backend, {
    schema,
    heartbeatInterval,
  }),
});

/** Read the body until it ends, or until `until` is in it. */
async function read(response: Response, until?: string) {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) {
      return text;
    }
    text += decoder.decode(value);
    if (until && text.includes(until)) {
      await reader.cancel();
      return text;
    }
  }
}

test('messages, in order, with ids', async () => {
  const { stream } = setup();
  const response = await stream.sseResponse({ channels: ['news'] });
  expect(response.headers.get('content-type')).toBe('text/event-stream');

  await stream.publish('news', { id: '1\n2', text: 'first' });
  await stream.publish('news', { text: 'second' });

  const text = await read(response, 'second');
  expect(text).toBe(
    'retry: 10000\nid: 12\nevent: data\ndata: {"id":"1\\n2","text":"first"}\n\n' +
      'event: data\ndata: {"text":"second"}\n\n',
  );
});

test('invalid messages from the backend are dropped', async () => {
  const backend = new MemoryEventStreamBackend();
  const { stream } = setup(backend);
  const response = await stream.sseResponse({
    channels: ['news'],
    getIdFromMessage: () => undefined,
  });
  await backend.publish('news', '{"text": 1}');
  await backend.publish('news', '{"id":"9","text":"ok"}');
  const text = await read(response, 'ok');
  expect(text).not.toContain('"text":1');
  expect(text).not.toContain('id: 9');
});

test('a heartbeat keeps it open, in the request context', async () => {
  const { stream } = setup(undefined, 5);
  const response = await requestContext.run(new Map(), () =>
    stream.sseResponse({ channels: ['news'] }),
  );
  expect(await read(response, 'heartbeat')).toContain('event: heartbeat');
});

test('it ends when the client goes away', async () => {
  const { stream } = setup();
  const controller = new AbortController();
  const response = await stream.sseResponse({
    channels: ['news'],
    signal: controller.signal,
  });
  controller.abort();
  expect(await read(response)).toBe('retry: 10000\n');
  // Nothing more is written
  await stream.publish('news', { text: 'late' });
});

test('a signal that aborted during subscribe ends it at once', async () => {
  const controller = new AbortController();
  const backend: EventStreamBackend = {
    publish: async () => 0,
    async createSubscriber() {
      return {
        async subscribe() {
          controller.abort();
        },
        close: vi.fn(),
      };
    },
  };
  const { stream } = setup(backend);
  const response = await stream.sseResponse({
    channels: ['news'],
    signal: controller.signal,
  });
  expect(await read(response)).toBe('');
});

test('close() ends the streams with a close event', async () => {
  const { stream } = setup();
  const response = await stream.sseResponse({ channels: ['news'] });
  await stream.close();
  expect(await read(response)).toBe(
    'retry: 10000\nevent: close\ndata: shutdown\n\n',
  );
});

test('a backend that loses the subscription ends it', async () => {
  const backend = new MemoryEventStreamBackend();
  const { stream } = setup(backend);
  const response = await stream.sseResponse({ channels: ['news'] });
  await backend.close();
  expect(await read(response)).toBe('retry: 10000\n');
});

test('a backend that fails to subscribe is an error', async () => {
  const backend: EventStreamBackend = {
    publish: async () => 0,
    createSubscriber: async () => {
      throw new Error('down');
    },
  };
  const { stream } = setup(backend);
  await expect(stream.sseResponse({ channels: ['news'] })).rejects.toThrow(
    'down',
  );
  await delay(1);
});
