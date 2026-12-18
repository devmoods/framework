/**
 * With PUBSUB_TRACE_DIR set, writes each step of the shared Pub/Sub sessions
 * of every `RedisEventStreamBackend` and `PostgresEventStreamBackend` in the
 * tests to an NDJSON file there. `specs/lifecycle/check-traces.ts` checks
 * them against the model. See specs/lifecycle/README.md.
 */
import { randomUUID } from 'node:crypto';
import * as diagnosticsChannel from 'node:diagnostics_channel';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { expect } from 'vitest';

import { type PubsubTraceEvent } from '../channels.js';

const dir = process.env.PUBSUB_TRACE_DIR;

if (dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${randomUUID()}.ndjson`);
  const ids = new WeakMap<object, number>();
  let nextId = 0;
  diagnosticsChannel.subscribe('devmoods:express-extras:pubsub', (message) => {
    const { source, ...event } = message as PubsubTraceEvent;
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
