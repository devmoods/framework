import * as diagnosticsChannel from 'node:diagnostics_channel';

import { createTestPostgres } from './utils.js';

import {
  TransactionAbortedError,
  type TransactionTraceEvent,
  transactionTraceChannel,
} from '../postgres.js';

/** The steps of the transactions that run in `callback`, without the state. */
async function traceSteps(callback: () => Promise<unknown>) {
  const events: TransactionTraceEvent[] = [];
  const onMessage = (message: unknown) => {
    events.push(message as TransactionTraceEvent);
  };
  diagnosticsChannel.subscribe('devmoods:postgres:transaction', onMessage);
  try {
    await callback();
  } finally {
    diagnosticsChannel.unsubscribe('devmoods:postgres:transaction', onMessage);
  }
  return events;
}

function steps(events: TransactionTraceEvent[]) {
  return events.map(({ transaction: _, state: __, ...step }) => step);
}

test('the trace has each step of a transaction, with the state before it', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const events = await traceSteps(() =>
    postgres
      .transaction(async () => {
        await postgres.query('SELECT 1');
        await postgres.onCommit(() => {});
        await postgres
          .transaction(async () => {
            await postgres.query('SELECT 1');
            throw new Error('Nested');
          })
          .catch(() => {});
        await postgres.transaction(async () => {});
        await postgres.query('SELECT x').catch(() => {});
        await postgres.query('SELECT 1').catch(() => {});
        await postgres.transaction(async () => {}).catch(() => {});
      })
      .catch(() => {}),
  );

  expect(steps(events)).toEqual([
    { step: 'begin' },
    { step: 'queryDone', kind: 'BEGIN', result: 'ok' },
    { step: 'userQuery', frame: 0 },
    { step: 'queryDone', kind: 'USER', result: 'ok' },
    { step: 'onCommit', frame: 0 },
    { step: 'nested', frame: 0, child: 1 },
    { step: 'queryDone', kind: 'SAVEPOINT', result: 'ok' },
    { step: 'userQuery', frame: 1 },
    { step: 'queryDone', kind: 'USER', result: 'ok' },
    { step: 'callbackThrows', frame: 1 },
    { step: 'continues', frame: 1 },
    { step: 'queryDone', kind: 'ROLLBACK_TO', result: 'ok' },
    { step: 'continues', frame: 1 },
    { step: 'queryDone', kind: 'RELEASE', result: 'ok' },
    { step: 'nested', frame: 0, child: 2 },
    { step: 'queryDone', kind: 'SAVEPOINT', result: 'ok' },
    { step: 'callbackReturns', frame: 2 },
    { step: 'continues', frame: 2 },
    { step: 'queryDone', kind: 'RELEASE', result: 'ok' },
    { step: 'userQuery', frame: 0 },
    { step: 'queryDone', kind: 'USER', result: 'error' },
    { step: 'userQuery', frame: 0 },
    { step: 'queryDone', kind: 'USER', result: 'aborted' },
    { step: 'nested', frame: 0, child: 3 },
    { step: 'queryDone', kind: 'SAVEPOINT', result: 'aborted' },
    { step: 'callbackReturns', frame: 0 },
    { step: 'continues', frame: 0 },
    { step: 'queryDone', kind: 'COMMIT', result: 'rollback' },
    { step: 'end' },
  ]);
  expect(new Set(events.map((event) => event.transaction)).size).toEqual(1);

  // The state before the step
  const byStep = (step: string) =>
    events.filter((event) => event.step === step).map((event) => event.state);

  expect(byStep('begin')[0]).toEqual({
    queue: 0,
    savepoints: [],
    commitHooks: [0],
    scopes: 1,
    isBroken: false,
    abortError: false,
    isFinishing: false,
    isReleased: false,
    isCommitted: false,
    isRolledBack: false,
  });
  expect(byStep('callbackThrows')[0]).toMatchObject({
    savepoints: ['sp_1'],
    commitHooks: [1, 0],
    scopes: 2,
  });

  // The error is not in the state yet: it is part of the step
  const [failed, ignored] = events
    .filter((event) => event.step === 'queryDone' && event.kind === 'USER')
    .slice(2);

  expect(failed.state).toMatchObject({ queue: 1, abortError: false });
  expect(ignored.state).toMatchObject({ queue: 1, abortError: true });
  expect(byStep('end')[0]).toMatchObject({
    queue: 0,
    isFinishing: true,
    isReleased: true,
    isRolledBack: true,
  });
});

test('the trace has a COMMIT, and the end of a failed BEGIN', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const committed = await traceSteps(() => postgres.transaction(() => {}));

  expect(steps(committed).slice(-2)).toEqual([
    { step: 'queryDone', kind: 'COMMIT', result: 'ok' },
    { step: 'end' },
  ]);

  const pool = postgres.getCurrentPool();
  const connect = pool.connect.bind(pool);
  vi.spyOn(pool, 'connect').mockImplementationOnce(async () => {
    const client = await connect();
    vi.spyOn(client, 'query').mockImplementationOnce(async () => {
      throw new Error('Lost');
    });
    return client;
  });
  const failed = await traceSteps(() =>
    postgres.transaction(() => {}).catch(() => {}),
  );

  expect(steps(failed)).toEqual([
    { step: 'begin' },
    { step: 'queryDone', kind: 'BEGIN', result: 'transport' },
    { step: 'end' },
  ]);
  // The connection broke in the step, not before it
  expect(failed[1].state.isBroken).toEqual(false);
  expect(failed[2].state.isBroken).toEqual(true);
});

test('the trace has a query that is not sent, and one client error', async () => {
  await using handle = await createTestPostgres({ query_timeout: 50 });
  const { postgres } = handle;

  let client!: ReturnType<typeof postgres.getCurrentTransaction>;
  let listeners: string[] = [];
  const events = await traceSteps(() =>
    expect(
      postgres.transaction(async () => {
        client = postgres.getCurrentTransaction();
        listeners = client!.client
          .listeners('error')
          .map((listener) => listener.name);
        client!.client.emit('error', new Error('Lost'));
        client!.client.emit('error', new Error('Lost again'));
        await Promise.allSettled([
          postgres.query('SELECT pg_sleep(0.2)'),
          postgres.query('SELECT 1'),
        ]);
      }),
    ).rejects.toThrow(TransactionAbortedError),
  );

  expect(steps(events)).toEqual([
    { step: 'begin' },
    { step: 'queryDone', kind: 'BEGIN', result: 'ok' },
    { step: 'clientError' },
    { step: 'userQuery', frame: 0 },
    { step: 'userQuery', frame: 0 },
    { step: 'queryDone', kind: 'USER', result: 'transport' },
    { step: 'queryDone', kind: 'USER', result: 'notSent' },
    { step: 'callbackReturns', frame: 0 },
    { step: 'end' },
  ]);
  // The trace stops listening when the transaction is done
  expect(listeners).toContain('traceClientError');
  expect(
    client!.client.listeners('error').map((listener) => listener.name),
  ).not.toContain('traceClientError');
});

test('the savepoints are up to date when a query of a nested transaction is done', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const events = await traceSteps(() =>
    postgres.transaction(async () => {
      await postgres
        .transaction(async () => {
          // Not awaited: its SAVEPOINT is done while the one around it waits
          // to roll back
          void postgres.transaction(async () => {}).catch(() => {});
        })
        .catch(() => {});
    }),
  );
  const waited = events.find(
    (event) => event.step === 'continues' && event.frame === 1,
  );

  expect(waited?.state.savepoints).toEqual(['sp_1', 'sp_2']);
  expect(waited?.state.commitHooks).toEqual([0, 0, 0]);
});

test('the queue is up to date when a query is done', async () => {
  await using handle = await createTestPostgres({ query_timeout: 50 });
  const { postgres } = handle;

  const events = await traceSteps(() =>
    expect(
      postgres.transaction(async () => {
        await postgres.query('SELECT pg_sleep(0.2)').catch(() => {});
        // Not awaited, and not sent: it is done before the callback returns
        void postgres.query('SELECT 1').catch(() => {});
      }),
    ).rejects.toThrow(TransactionAbortedError),
  );

  expect(steps(events).slice(-3)).toEqual([
    { step: 'queryDone', kind: 'USER', result: 'notSent' },
    { step: 'callbackReturns', frame: 0 },
    { step: 'end' },
  ]);

  const returns = events.find((event) => event.step === 'callbackReturns');

  expect(returns?.state.queue).toBe(0);
});

test('the trace says when the savepoint methods are used by hand', async () => {
  await using handle = await createTestPostgres();
  const { postgres } = handle;

  const events = await traceSteps(() =>
    postgres.transaction(async () => {
      const tx = postgres.getCurrentTransaction()!;
      const savepoint = await tx.createSavepoint();
      await tx.rollbackToSavepoint(savepoint);
      await tx.releaseSavepoint(savepoint);

      expect(tx.savepoints).toEqual([]);
    }),
  );

  expect(steps(events).filter((event) => event.step === 'outOfModel')).toEqual([
    { step: 'outOfModel', reason: 'createSavepoint()' },
    { step: 'outOfModel', reason: 'rollbackToSavepoint()' },
    { step: 'outOfModel', reason: 'releaseSavepoint()' },
  ]);
});

// The trace collector subscribes when POSTGRES_TRACE_DIR is set
test.skipIf(process.env.POSTGRES_TRACE_DIR)(
  'nothing is published without a subscriber',
  async () => {
    await using handle = await createTestPostgres();
    const { postgres } = handle;

    const publish = vi.spyOn(transactionTraceChannel, 'publish');
    await postgres.transaction(async () => {
      await postgres.query('SELECT 1');
    });

    expect(publish).not.toHaveBeenCalled();
  },
);
