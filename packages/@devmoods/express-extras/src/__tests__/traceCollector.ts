/**
 * Writes the trace events of the code to NDJSON files, for the checks
 * against the models in specs/lifecycle (see its README.md):
 *
 * - with PUBSUB_TRACE_DIR set, each step of the shared Pub/Sub sessions of
 *   every `RedisEventStreamBackend` and `PostgresEventStreamBackend`
 * - with RESOURCES_TRACE_DIR set, each step of `start()` and the shutdown of
 *   every app
 * - with JOBS_TRACE_DIR set, each step of every `PostgresJobBackend` and
 *   `RedisJobBackend`, in `postgres/` and `redis/` in it, for the checks
 *   against the models in specs/jobs
 *
 * `specs/lifecycle/check-traces.ts` and `check-resources-traces.ts`, and
 * `specs/jobs/check-postgres-traces.ts` and `check-redis-traces.ts`, check
 * them.
 */
import { randomUUID } from 'node:crypto';
import * as diagnosticsChannel from 'node:diagnostics_channel';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { expect } from 'vitest';

/**
 * One trace per `source` object: the backend, or the app. With `perTest`,
 * one per object and test: the job backends of a test file can be used by
 * all its tests.
 */
function collect(
  channel: string,
  dir: string | undefined,
  { perTest = false } = {},
) {
  if (!dir) {
    return;
  }
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${randomUUID()}.ndjson`);
  const ids = new WeakMap<object, Map<string | undefined, number>>();
  let nextId = 0;
  diagnosticsChannel.subscribe(channel, (message) => {
    const { source, ...event } = message as { source: object };
    const { testPath, currentTestName } = expect.getState();
    let traces = ids.get(source);
    if (!traces) {
      traces = new Map();
      ids.set(source, traces);
    }
    const key = perTest ? currentTestName : undefined;
    let trace = traces.get(key);
    if (trace === undefined) {
      trace = nextId++;
      traces.set(key, trace);
    }
    appendFileSync(
      file,
      `${JSON.stringify({
        testFile: testPath ? relative(process.cwd(), testPath) : null,
        test: currentTestName ?? null,
        trace,
        ...event,
      })}\n`,
    );
  });
}

collect('devmoods:express-extras:pubsub', process.env.PUBSUB_TRACE_DIR);
collect('devmoods:express-extras:resources', process.env.RESOURCES_TRACE_DIR);
const jobs = process.env.JOBS_TRACE_DIR;
collect(
  'devmoods:express-extras:postgres-jobs',
  jobs && join(jobs, 'postgres'),
  {
    perTest: true,
  },
);
collect('devmoods:express-extras:redis-jobs', jobs && join(jobs, 'redis'), {
  perTest: true,
});
