/**
 * Checks the traces of the shared Pub/Sub sessions against the model: the
 * steps of each `RedisEventStreamBackend` and `PostgresEventStreamBackend`
 * become a run of the steps in pubsub_traces.qnt, and `quint test` runs
 * them. See README.md.
 *
 * Usage: node check-traces.ts <trace dir> [--expect-failure]
 *
 * The trace dir has the NDJSON files that the express-extras tests write
 * with PUBSUB_TRACE_DIR set. With --expect-failure, it fails when the traces
 * pass: for a trace of a bug, to check that the check finds it.
 */
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  bool,
  checkTraces,
  int,
  oneOf,
  parseArgs,
  type Trace,
  type TraceEvent,
} from '../lib/traces.ts';

interface State {
  closed: boolean;
  session: number | null;
  subscribers: number[];
  channels: [string, number[]][];
  listens: string[];
  commands: number;
}

interface PubsubEvent extends TraceEvent {
  trace: number;
  backend?: string;
  subscriber?: number;
  session?: number;
  channels?: string[];
  channel?: string;
  command?: string;
  result?: string;
  ok?: boolean;
  reason?: string;
  state: State;
}

const BACKENDS = new Set(['postgres', 'redis']);
const COMMANDS = new Set(['listen', 'unlisten']);
const RESULTS = new Set(['ok', 'serverError', 'clientError']);

/** The model numbers the channels: in the order they come in the trace. */
const channelNumbers = new WeakMap<Trace<PubsubEvent>, Map<string, number>>();

function channel(trace: Trace<PubsubEvent>, name: unknown): number {
  if (typeof name !== 'string') {
    throw new Error(`Not a channel: ${JSON.stringify(name)}`);
  }
  let numbers = channelNumbers.get(trace);
  if (!numbers) {
    numbers = new Map();
    channelNumbers.set(trace, numbers);
  }
  let number = numbers.get(name);
  if (number === undefined) {
    number = numbers.size;
    numbers.set(name, number);
  }
  return number;
}

const subscriber = (event: PubsubEvent) =>
  int(event.subscriber, 'a subscriber');

const session = (event: PubsubEvent) => int(event.session, 'a session');

const set = (values: number[]) => `Set(${values.join(', ')})`;

function quintState(state: State, trace: Trace<PubsubEvent>): string {
  const channels = state.channels.map(
    ([name, subscribers]) =>
      `${channel(trace, name)} -> ${set(subscribers.map((x) => int(x, 'a subscriber')))}`,
  );
  return `{ ${[
    `closed: ${bool(state.closed)}`,
    `session: ${state.session === null ? -1 : int(state.session, 'a session')}`,
    `subscribers: ${set(state.subscribers.map((x) => int(x, 'a subscriber')))}`,
    `channels: Map(${channels.join(', ')})`,
    `listens: ${set(state.listens.map((name) => channel(trace, name)))}`,
    `commands: ${int(state.commands)}`,
  ].join(', ')} }`;
}

function quintStep(event: PubsubEvent, trace: Trace<PubsubEvent>): string {
  switch (event.step) {
    case 'createSubscriber':
      return `stepCreateSubscriber(${subscriber(event)})`;
    case 'createReturns':
      return `stepCreateReturns(${subscriber(event)})`;
    case 'subscribe': {
      const channels = (event.channels ?? []).map((name) =>
        channel(trace, name),
      );
      return `stepSubscribe(${subscriber(event)}, [${channels.join(', ')}])`;
    }
    case 'resumes':
      return `stepResumes(${subscriber(event)})`;
    case 'close':
      return `stepClose(${subscriber(event)})`;
    case 'backendClose':
      return 'stepBackendClose';
    case 'connectSettles':
      return `stepConnectSettles(${session(event)}, ${bool(event.ok)})`;
    case 'connectionFails':
      return `stepConnectionFails(${session(event)})`;
    case 'commandReturns':
      return `stepCommandReturns(${session(event)}, "${oneOf(event.command, COMMANDS)}", ${channel(trace, event.channel)}, "${oneOf(event.result, RESULTS)}")`;
    default:
      throw new Error(`Unknown step: ${JSON.stringify(event.step)}`);
  }
}

const { traceDir, expectFailure } = parseArgs();

await checkTraces<PubsubEvent>(
  {
    specDir: dirname(fileURLToPath(import.meta.url)),
    module: 'pubsub_traces',
    noun: 'backends',
    traceDirVariable: 'PUBSUB_TRACE_DIR',
    key: 'trace',
    skipReason(trace) {
      const outOfModel = trace.events.find(
        (event) => event.step === 'outOfModel',
      );
      if (outOfModel) {
        return `out of the model: ${String(outOfModel.reason)}`;
      }
      return null;
    },
    init(trace) {
      const backend = oneOf(trace.events[0].backend, BACKENDS);
      const subscribers = trace.events.reduce(
        (count, event) =>
          event.subscriber === undefined
            ? count
            : Math.max(count, subscriber(event) + 1),
        0,
      );
      return {
        text: `stepInit("${backend}", ${subscribers})`,
        events: 0,
      };
    },
    state: (event, trace) => quintState(event.state, trace),
    step: quintStep,
  },
  traceDir,
  expectFailure,
);
