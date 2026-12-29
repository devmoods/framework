/**
 * Checks the traces of `postgres.transaction()` against the model: each
 * transaction becomes a run of the steps in traces.qnt, and `quint test`
 * runs them. See README.md.
 *
 * Usage: node check-traces.ts <trace dir> [--expect-failure]
 *
 * The trace dir has the NDJSON files that the tests write with
 * POSTGRES_TRACE_DIR set. With --expect-failure, it fails when the traces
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
  type TraceEvent,
} from '../lib/traces.ts';

interface State {
  queue: number;
  savepoints: string[];
  commitHooks: number[];
  scopes: number;
  isBroken: boolean;
  abortError: boolean;
  isFinishing: boolean;
  isReleased: boolean;
  isCommitted: boolean;
  isRolledBack: boolean;
}

interface TransactionEvent extends TraceEvent {
  tx: number;
  kind?: string;
  result?: string;
  frame?: number;
  child?: number;
  reason?: string;
  state: State;
}

const KINDS = new Set([
  'BEGIN',
  'USER',
  'SAVEPOINT',
  'RELEASE',
  'ROLLBACK_TO',
  'COMMIT',
  'ROLLBACK',
]);
const RESULTS = new Set([
  'ok',
  'rollback',
  'aborted',
  'error',
  'transport',
  'notSent',
]);

/**
 * Quint takes about a minute for a run of 500 steps, and more than twice as
 * long for twice as many. A transaction with more is skipped, like one
 * around a property test with hundreds of queries.
 */
const MAX_STEPS = 250;

function savepointNumber(name: unknown): number {
  const match = typeof name === 'string' ? /^sp_(\d+)$/.exec(name) : null;
  if (!match) {
    throw new Error(`Not a savepoint of postgres.transaction(): ${name}`);
  }
  return Number(match[1]);
}

function quintState(state: State): string {
  return `{ ${[
    `queue: ${int(state.queue)}`,
    `savepoints: [${state.savepoints.map(savepointNumber).join(', ')}]`,
    `commitHooks: [${state.commitHooks.map((n) => int(n)).join(', ')}]`,
    `scopes: ${int(state.scopes)}`,
    `isBroken: ${bool(state.isBroken)}`,
    `abortError: ${bool(state.abortError)}`,
    `isFinishing: ${bool(state.isFinishing)}`,
    `isReleased: ${bool(state.isReleased)}`,
    `isCommitted: ${bool(state.isCommitted)}`,
    `isRolledBack: ${bool(state.isRolledBack)}`,
  ].join(', ')} }`;
}

const frame = (event: TransactionEvent) => int(event.frame, 'a frame');

function quintStep(event: TransactionEvent): string {
  switch (event.step) {
    case 'begin':
      return 'stepBegin';
    case 'queryDone':
      return `stepQueryDone("${oneOf(event.kind, KINDS)}", "${oneOf(event.result, RESULTS)}")`;
    case 'userQuery':
      return `stepUserQuery(${frame(event)})`;
    case 'onCommit':
      return `stepOnCommit(${frame(event)})`;
    case 'nested':
      return `stepNested(${frame(event)}, ${int(event.child, 'a frame')})`;
    case 'callbackReturns':
      return `stepCallbackReturns(${frame(event)}, ${int(event.state.scopes)})`;
    case 'callbackThrows':
      return `stepCallbackThrows(${frame(event)})`;
    case 'continues':
      return `stepContinues(${frame(event)})`;
    case 'clientError':
      return 'stepClientError';
    case 'end':
      return 'stepEnd';
    default:
      throw new Error(`Unknown step: ${JSON.stringify(event.step)}`);
  }
}

const { traceDir, expectFailure } = parseArgs();

await checkTraces<TransactionEvent>(
  {
    specDir: dirname(fileURLToPath(import.meta.url)),
    module: 'traces',
    noun: 'transactions',
    traceDirVariable: 'POSTGRES_TRACE_DIR',
    key: 'tx',
    skipReason(trace) {
      const outOfModel = trace.events.find(
        (event) => event.step === 'outOfModel',
      );
      if (outOfModel) {
        return `out of the model: ${String(outOfModel.reason)}`;
      }
      if (trace.events[0]?.step !== 'begin') {
        return 'started before the trace';
      }
      if (trace.events.length > MAX_STEPS) {
        return `more than ${MAX_STEPS} steps, too slow to check`;
      }
      return null;
    },
    init: () => ({ text: 'stepBegin', events: 1 }),
    state: (event) => quintState(event.state),
    // The code publishes it after release(): the top-level transaction is
    // done then.
    stateAfter: (event) => event.step === 'end',
    step: quintStep,
  },
  traceDir,
  expectFailure,
);
