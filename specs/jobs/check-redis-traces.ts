/**
 * Checks the traces of `RedisJobBackend` against the model: the steps of
 * each backend in each test become a run of the steps in
 * redis_jobs_traces.qnt, and `quint test` runs them. See README.md.
 *
 * Usage: node check-redis-traces.ts <trace dir> [--expect-failure]
 *
 * The trace dir has the NDJSON files that the express-extras tests write in
 * `redis/` of JOBS_TRACE_DIR. With --expect-failure, it fails when the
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

/**
 * A payload in the model is a number with the attempt in its last digit,
 * and how many times it was retried in the one before: see `rawOf()`.
 */
const MAX_DIGIT = 9;

const { traceDir, expectFailure } = parseArgs();

await checkTraces<JobsEvent>(
  {
    specDir: dirname(fileURLToPath(import.meta.url)),
    module: 'redis_jobs_traces',
    noun: 'backends',
    traceDirVariable: 'JOBS_TRACE_DIR',
    key: 'trace',
    trim: (events) => trimJobs(events, { oneQueue: true }),
    skipReason(trace) {
      const a = analysis(trace.events);
      if (a.skip) {
        return a.skip;
      }
      const retries = trace.events.filter(
        (event) => event.step === 'retryFailed',
      ).length;
      // A run that fails after the last claim adds one
      const attempts =
        Math.max(
          0,
          ...trace.events.flatMap((event) =>
            claimedJobs(event).map((job) => job.attempts),
          ),
        ) + 1;
      if (retries >= MAX_DIGIT || attempts > MAX_DIGIT) {
        return `more than ${MAX_DIGIT} retries or attempts`;
      }
      return null;
    },
    init(trace) {
      const a = analysis(trace.events);
      return {
        text: `stepInit(${a.workers.size}, ${a.enqueues.length}, ${a.retries}, ${a.concurrency})`,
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

      const jobs = (ids: string[]) =>
        set([...new Set(ids.flatMap((id) => a.jobsOf.get(id) ?? []))]);
      switch (event.step) {
        case 'claimed': {
          const [job] = claimedJobs(event);
          return job
            ? `stepClaimedJob(${w()}, ${jobs([job.job])}, ${int(job.attempts)}, ${bool(job.leaseOver)})`
            : `stepClaimedNone(${w()}, ${bool(event.sleeps)}, ${bool(event.now)})`;
        }
        case 'publish':
          return 'stepPublish';
        case 'retryFailed':
          return `stepRetry(${jobs(event.jobs as string[])}, ${int(event.moved)})`;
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
