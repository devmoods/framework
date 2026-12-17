/**
 * With POSTGRES_TRACE_DIR set, writes each step of every
 * `postgres.transaction()` in the tests to an NDJSON file there.
 * `specs/postgres-transactions/check-traces.ts` checks them against the
 * model. See specs/postgres-transactions/README.md.
 */
import { randomUUID } from 'node:crypto';
import * as diagnosticsChannel from 'node:diagnostics_channel';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join, relative } from 'node:path';

import { expect } from 'vitest';

import { type TransactionTraceEvent } from '../postgres.js';

const dir = process.env.POSTGRES_TRACE_DIR;

if (dir) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${randomUUID()}.ndjson`);
  const ids = new WeakMap<object, number>();
  let nextId = 0;
  diagnosticsChannel.subscribe('devmoods:postgres:transaction', (message) => {
    const { transaction, ...event } = message as TransactionTraceEvent;
    let tx = ids.get(transaction);
    if (tx === undefined) {
      tx = nextId++;
      ids.set(transaction, tx);
    }
    const { testPath, currentTestName } = expect.getState();
    appendFileSync(
      file,
      `${JSON.stringify({
        testFile: testPath ? relative(process.cwd(), testPath) : null,
        test: currentTestName ?? null,
        tx,
        ...event,
      })}\n`,
    );
  });
}
