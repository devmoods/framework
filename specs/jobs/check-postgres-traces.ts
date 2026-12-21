/**
 * Checks the traces of `PostgresJobBackend` against the model: the steps of
 * each backend in each test become a run of the steps in
 * postgres_jobs_traces.qnt, and `quint test` runs them. See README.md.
 *
 * Usage: node check-postgres-traces.ts <trace dir> [--expect-failure]
 *
 * The trace dir has the NDJSON files that the express-extras tests write in
 * `postgres/` of JOBS_TRACE_DIR. With --expect-failure, it fails when the
 * traces pass: for a trace of a bug, to check that the check finds it.
 */
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  analysis,
  claimedJobs,
  type JobsEvent,
  quintCodeState,
  set,
  trimJobs,
  workerStep,
} from './jobs-traces.ts';

import { bool, checkTraces, int, parseArgs } from '../lib/traces.ts';

/** `KEY_ID` in common.qnt: the row of the jobs with the key. */
const KEY_ID = 100;

const { traceDir, expectFailure } = parseArgs();

await checkTraces<JobsEvent>(
  {
    specDir: dirname(fileURLToPath(import.meta.url)),
    module: 'postgres_jobs_traces',
    noun: 'backends',
    traceDirVariable: 'JOBS_TRACE_DIR',
    key: 'trace',
    trim: (events) => trimJobs(events, { oneQueue: false }),
    skipReason(trace) {
      const a = analysis(trace.events);
      if (a.skip) {
        return a.skip;
      }
      if (a.enqueues.length >= KEY_ID) {
        return `more than ${KEY_ID} jobs`;
      }
      return null;
    },
    init(trace) {
      const a = analysis(trace.events);
      // KEY_ID always: the properties read it
      const rows = [KEY_ID, ...a.enqueues.map((_, j) => j)];
      return {
        text: `stepInit(${a.workers.size}, ${set([...new Set(rows)])}, ${a.enqueues.length}, ${a.retries}, ${a.concurrency})`,
        events: 0,
      };
    },
    state: (event, trace) => quintCodeState(event, analysis(trace.events)),
    step(event, trace) {
      const a = analysis(trace.events);
      const common = workerStep(event, a);
      if (common) {
        return common;
      }
      const w = () => a.workers.get(int(event.worker, 'a worker'))!;

      /** The row of a job of the trace, or undefined. */
      const rowOf = (job: string) => {
        const numbers = a.jobsOf.get(job);
        if (!numbers) {
          return undefined;
        }
        return a.enqueues[numbers[0]].keyed ? KEY_ID : numbers[0];
      };
      switch (event.step) {
        case 'claimed': {
          const claimed = claimedJobs(event).map(
            ({ job, attempts, leaseOver }) =>
              `{ row: ${rowOf(job)!}, attempts: ${int(attempts)}, leaseOver: ${bool(leaseOver)} }`,
          );
          return `stepClaimed(${w()}, ${int(event.limit)}, [${claimed.join(', ')}])`;
        }
        case 'nextDue':
          return `stepNextDue(${w()}, ${bool(event.sleeps)}, ${bool(event.now)})`;
        case 'retryFailed': {
          if (event.id !== undefined) {
            const row = rowOf(event.id);
            return row === undefined
              ? 'stepRetry(Set(), 0, false)'
              : `stepRetry(Set(${row}), ${int(event.count)}, true)`;
          }
          const rows = a.enqueues.flatMap((enqueue, j) =>
            (event.queue === undefined || enqueue.queue === event.queue) &&
            (event.jobName === undefined || enqueue.jobName === event.jobName)
              ? [enqueue.keyed ? KEY_ID : j]
              : [],
          );
          return `stepRetry(${set([...new Set(rows)])}, ${int(event.count)}, false)`;
        }
        case 'deleteFailed':
          return `stepDeleteFailed(${int(event.count)})`;
        default:
          throw new Error(`Unknown step: ${JSON.stringify(event.step)}`);
      }
    },
  },
  traceDir,
  expectFailure,
);
