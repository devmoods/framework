/**
 * Checks the traces of the app resources against the model: the steps of
 * `start()` and the shutdown of each app become a run of the steps in
 * resources_traces.qnt, and `quint test` runs them. See README.md.
 *
 * Usage: node check-resources-traces.ts <trace dir> [--expect-failure]
 *
 * The trace dir has the NDJSON files that the express-extras tests write
 * with RESOURCES_TRACE_DIR set. With --expect-failure, it fails when the
 * traces pass: for a trace of a bug, to check that the check finds it.
 */
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  bool,
  checkTraces,
  int,
  oneOf,
  parseArgs,
  type TraceEvent,
} from '../lib/traces.ts';

interface State {
  started: number[];
  starting: boolean;
  handlers: boolean;
  stopping: boolean;
  listening: boolean;
}

interface ResourcesEvent extends TraceEvent {
  trace: number;
  resources: number;
  call?: number;
  run?: number;
  loop?: number;
  at?: string;
  phase?: string;
  resource?: number;
  ok?: boolean;
  code?: number;
  reason?: string;
  state: State;
}

const CALL_WAITS = new Set(['run', 'onStart', 'listen', 'rollback']);
const PHASES = new Set([
  'delay',
  'beforeApp',
  'beforeRes',
  'drain',
  'onShutdown',
  'stops',
  'afterApp',
  'afterRes',
]);

function quintState(state: State): string {
  const started = state.started.map((i) => int(i, 'a resource'));
  return `{ ${[
    `started: [${started.join(', ')}]`,
    `starting: ${bool(state.starting)}`,
    `handlers: ${bool(state.handlers)}`,
    `stopping: ${bool(state.stopping)}`,
    `listening: ${bool(state.listening)}`,
  ].join(', ')} }`;
}

function quintStep(event: ResourcesEvent): string {
  switch (event.step) {
    case 'start':
      return `stepStart(${int(event.call, 'a call')})`;
    case 'signal':
      return 'stepSignal';
    case 'resourceStartSettles':
      return `stepResourceStartSettles(${int(event.run, 'a run')}, ${bool(event.ok)})`;
    case 'runRejects':
      return `stepRunRejects(${int(event.run, 'a run')})`;
    case 'stopSettles':
      return `stepStopSettles(${int(event.loop, 'a loop')}, ${bool(event.ok)})`;
    case 'callResumes':
      return `stepCallResumes(${int(event.call, 'a call')}, "${oneOf(event.at, CALL_WAITS)}", ${bool(event.ok)})`;
    case 'shutdownResumes': {
      const resource =
        event.resource === undefined ? -1 : int(event.resource, 'a resource');
      return `stepShutdownResumes("${oneOf(event.phase, PHASES)}", ${resource}, ${bool(event.ok)})`;
    }
    case 'exit':
      return `stepExit(${int(event.code, 'an exit code')})`;
    default:
      throw new Error(`Unknown step: ${JSON.stringify(event.step)}`);
  }
}

/**
 * Why the app is not in the model: an `outOfModel` step, or a `start()`
 * while another one runs. A call is done when it listens, or after its
 * rollback.
 */
function skipReason(events: ResourcesEvent[]): string | null {
  if (events.length === 0) {
    return 'no steps of the model';
  }
  const running = new Set<number>();

  for (const event of events) {
    if (event.step === 'outOfModel') {
      return `out of the model: ${String(event.reason)}`;
    }
    if (event.step === 'start') {
      if (running.size > 0) {
        return 'out of the model: start() while another start() runs';
      }
      running.add(int(event.call, 'a call'));
    }
    if (
      event.step === 'callResumes' &&
      (event.at === 'rollback' || (event.at === 'listen' && event.ok))
    ) {
      running.delete(int(event.call, 'a call'));
    }
  }
  return null;
}

const { traceDir, expectFailure } = parseArgs();

await checkTraces<ResourcesEvent>(
  {
    specDir: dirname(fileURLToPath(import.meta.url)),
    module: 'resources_traces',
    noun: 'apps',
    traceDirVariable: 'RESOURCES_TRACE_DIR',
    key: 'trace',
    // The model ends at the exit, and has no app.stop()
    trim(events) {
      const exit = events.findIndex((event) => event.step === 'exit');
      const stop = events.findIndex((event) => event.step === 'stop');
      const end = Math.min(
        exit === -1 ? events.length : exit + 1,
        stop === -1 ? events.length : stop,
      );
      return events.slice(0, end);
    },
    skipReason: (trace) => skipReason(trace.events),
    init(trace) {
      return {
        text: `stepInit(${int(trace.events[0].resources, 'a count')})`,
        events: 0,
      };
    },
    state: (event) => quintState(event.state),
    step: quintStep,
  },
  traceDir,
  expectFailure,
);
