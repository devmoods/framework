/**
 * Writes the trace events of the code to NDJSON files, for the checks
 * against the models in specs/lifecycle (see its README.md):
 *
 * - with PUBSUB_TRACE_DIR set, each step of the shared Pub/Sub sessions of
 *   every `RedisEventStreamBackend` and `PostgresEventStreamBackend`
 * - with RESOURCES_TRACE_DIR set, each step of `start()` and the shutdown of
 *   every app
 *
 * `specs/lifecycle/check-traces.ts` and `check-resources-traces.ts` check
 * them.
 */
import { randomUUID } from 'node:crypto';
import * as diagnosticsChannel from 'node:diagnostics_channel';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { expect } from 'vitest';

/** One trace per `source` object: the backend, or the app. */
function collect(channel: string, dir: string | undefined) {
  if (!dir) {
    return;
  }
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${randomUUID()}.ndjson`);
  const ids = new WeakMap<object, number>();
  let nextId = 0;
  diagnosticsChannel.subscribe(channel, (message) => {
    const { source, ...event } = message as { source: object };
    let trace = ids.get(source);
    if (trace === undefined) {
      trace = nextId++;
      ids.set(source, trace);
    }
    const { testPath, currentTestName } = expect.getState();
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
