import * as diagnosticsChannel from 'node:diagnostics_channel';

import { impress, type ResourcesTraceEvent } from '../listen.js';
import { getLogger } from '../logger.js';
import { type AppResource } from '../resources.js';

// The steps of start() and the shutdown, for the trace check in
// specs/lifecycle. These tests stay in the model, so their traces are
// checked too, except where a test says so.

const channel = 'devmoods:express-extras:resources';
const events: ResourcesTraceEvent[] = [];
const collect = (message: unknown) => {
  events.push(message as ResourcesTraceEvent);
};

beforeEach(() => {
  events.length = 0;
  diagnosticsChannel.subscribe(channel, collect);
  vi.spyOn(getLogger(), 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
});

afterEach(() => {
  diagnosticsChannel.unsubscribe(channel, collect);
});

/** The steps, without the state. */
const steps = () =>
  events.map(({ resources: _r, source: _s, state: _t, ...step }) => step);

async function terminate(app: ReturnType<typeof impress>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const terminating = app.terminate();
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    await terminating;
  } finally {
    vi.useRealTimers();
  }
}

const failing = (name: string, hook: keyof AppResource): AppResource => ({
  name,
  [hook]: () => Promise.reject(new Error(`${hook} of ${name} failed`)),
});

// The collector of the trace check listens too, when it runs
test.skipIf(process.env.RESOURCES_TRACE_DIR)(
  'the channel has no events without a subscriber',
  async () => {
    diagnosticsChannel.unsubscribe(channel, collect);
    const app = impress({ resources: [{ name: 'a' }] });
    await app.start();
    await app.stop();

    expect(events).toEqual([]);
  },
);

test('start(), and a shutdown where a stop() fails', async () => {
  const app = impress({ resources: [{ name: 'a' }, failing('b', 'stop')] });
  await app.start();
  await terminate(app);

  expect(process.exit).toHaveBeenCalledWith(1);
  expect(steps()).toEqual([
    { step: 'start', call: 0 },
    { step: 'resourceStartSettles', run: 0, ok: true },
    { step: 'resourceStartSettles', run: 0, ok: true },
    { step: 'callResumes', call: 0, at: 'run', ok: true },
    { step: 'callResumes', call: 0, at: 'onStart', ok: true },
    { step: 'callResumes', call: 0, at: 'listen', ok: true },
    { step: 'signal' },
    { step: 'shutdownResumes', phase: 'delay', ok: true },
    { step: 'shutdownResumes', phase: 'beforeApp', ok: true },
    { step: 'shutdownResumes', phase: 'beforeRes', resource: 1, ok: true },
    { step: 'shutdownResumes', phase: 'beforeRes', resource: 0, ok: true },
    { step: 'shutdownResumes', phase: 'drain', ok: true },
    { step: 'shutdownResumes', phase: 'onShutdown', ok: true },
    { step: 'stopSettles', loop: 0, ok: false },
    { step: 'stopSettles', loop: 0, ok: true },
    { step: 'shutdownResumes', phase: 'stops', ok: true },
    { step: 'shutdownResumes', phase: 'afterApp', ok: true },
    { step: 'shutdownResumes', phase: 'afterRes', resource: 1, ok: true },
    { step: 'shutdownResumes', phase: 'afterRes', resource: 0, ok: true },
    { step: 'exit', code: 1 },
  ]);
  expect(events.every((event) => event.resources === 2)).toBe(true);
  expect(events.every((event) => event.source === app)).toBe(true);
  // Before the signal
  expect(events[6].state).toEqual({
    started: [0, 1],
    starting: true,
    handlers: true,
    stopping: false,
    listening: true,
  });
  // Before the exit
  expect(events.at(-1)!.state).toEqual({
    started: [],
    starting: true,
    handlers: false,
    stopping: true,
    listening: false,
  });
});

test('a resource that fails to start, and a hook of the app that fails', async () => {
  const app = impress({
    resources: [{ name: 'a' }, failing('b', 'start')],
  });

  await expect(app.start()).rejects.toThrow('start of b failed');

  expect(steps()).toEqual([
    { step: 'start', call: 0 },
    { step: 'resourceStartSettles', run: 0, ok: true },
    { step: 'resourceStartSettles', run: 0, ok: false },
    { step: 'stopSettles', loop: 0, ok: true },
    { step: 'runRejects', run: 0 },
    { step: 'callResumes', call: 0, at: 'run', ok: false },
    { step: 'callResumes', call: 0, at: 'rollback', ok: true },
  ]);

  // A start() again, after the failure, is in the model too
  events.length = 0;
  const onStart = () => Promise.reject(new Error('onStart failed'));
  const second = impress({ onStart, afterShutdown: onStart });

  await expect(second.start()).rejects.toThrow('onStart failed');

  await terminate(second);

  expect(steps()).toEqual([
    { step: 'start', call: 0 },
    { step: 'callResumes', call: 0, at: 'run', ok: true },
    { step: 'callResumes', call: 0, at: 'onStart', ok: false },
    { step: 'callResumes', call: 0, at: 'rollback', ok: true },
    { step: 'outOfModel', reason: 'a signal without the handlers' },
    { step: 'shutdownResumes', phase: 'afterApp', ok: false },
    { step: 'exit', code: 1 },
  ]);
});

test('what is not in the model', async () => {
  const resource = { name: 'a' };
  const twice = impress({ resources: [resource, resource] });
  await twice.start();
  await twice.start().catch(() => {});
  await twice.stop();

  expect(steps().slice(0, 2)).toEqual([
    { step: 'outOfModel', reason: 'a resource is in the list twice' },
    { step: 'outOfModel', reason: 'a resource is in the list twice' },
  ]);
  expect(events.at(-1)).toMatchObject({ step: 'outOfModel' });

  events.length = 0;
  const app = impress();
  await app.start();
  await app.start().catch(() => {});
  await app.stop();

  expect(steps()).toEqual([
    { step: 'start', call: 0 },
    { step: 'callResumes', call: 0, at: 'run', ok: true },
    { step: 'callResumes', call: 0, at: 'onStart', ok: true },
    { step: 'callResumes', call: 0, at: 'listen', ok: true },
    { step: 'outOfModel', reason: 'start() when it was started' },
    { step: 'callResumes', call: 1, at: 'run', ok: true },
    { step: 'callResumes', call: 1, at: 'onStart', ok: true },
    { step: 'callResumes', call: 1, at: 'listen', ok: false },
    { step: 'stop' },
  ]);
});

test('a process.exit() that throws ends in the catch of the shutdown', async () => {
  vi.mocked(process.exit).mockImplementation(() => {
    throw new Error('process.exit()');
  });
  const app = impress();
  await app.start();

  await expect(terminate(app)).rejects.toThrow('process.exit()');

  expect(steps().slice(-2)).toEqual([
    { step: 'exit', code: 0 },
    { step: 'outOfModel', reason: 'the shutdown failed' },
  ]);
});
