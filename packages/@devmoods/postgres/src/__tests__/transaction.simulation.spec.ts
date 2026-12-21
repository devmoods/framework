/**
 * Deterministic simulation of `postgres.transaction()`: a few transactions at
 * once, with nested transactions, queries that fail, queries that are not
 * awaited and `onCommit()` hooks, against a real Postgres. A fast-check
 * scheduler picks the order of every query, and the network times out or
 * loses answers. After the run, Postgres must have the rows of exactly the
 * transactions that say they committed, and the hooks of exactly those must
 * have run, once.
 */
import * as fc from 'fast-check';

import {
  type ClientLog,
  type Fault,
  faultArb,
  schedulePool,
} from './simulation.js';
import { createTestPostgres } from './utils.js';

import { CommitHookError } from '../postgres.js';
import { sql } from '../sql.js';

type Op =
  /** An INSERT of a new row. Not awaited: a stray, that may come too late. */
  | { kind: 'insert'; awaited: boolean }
  /** A query that fails in Postgres (22012), and maybe is caught. */
  | { kind: 'fail'; caught: boolean }
  /** An `onCommit()` hook, that may throw or run a query itself. */
  | { kind: 'onCommit'; throws: boolean; query: boolean }
  /** A nested `postgres.transaction()`, maybe not awaited, maybe caught. */
  | { kind: 'nested'; body: Body; awaited: boolean; caught: boolean }
  /** The callback throws. */
  | { kind: 'throw' };

/** A callback: its ops one by one, or all at once. */
interface Body {
  ops: Op[];
  parallel: boolean;
}

/** Mostly `usual`, sometimes the other. */
const mostly = (usual: boolean) =>
  fc.oneof({ weight: 4, arbitrary: fc.constant(usual) }, fc.constant(!usual));

const { body: bodyArb } = fc.letrec<{ body: Body; op: Op }>((tie) => ({
  body: fc.record({
    ops: fc.array(tie('op'), { maxLength: 6, size: 'max' }),
    parallel: mostly(false),
  }),
  op: fc.oneof(
    { depthSize: 'small', withCrossShrink: true },
    {
      weight: 6,
      arbitrary: fc.record({
        kind: fc.constant('insert' as const),
        awaited: mostly(true),
      }),
    },
    fc.record({ kind: fc.constant('fail' as const), caught: mostly(true) }),
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant('onCommit' as const),
        throws: mostly(false),
        query: fc.boolean(),
      }),
    },
    {
      weight: 3,
      arbitrary: fc.record({
        kind: fc.constant('nested' as const),
        body: tie('body') as fc.Arbitrary<Body>,
        awaited: mostly(true),
        caught: fc.boolean(),
      }),
    },
    fc.constant({ kind: 'throw' as const }),
  ),
}));

/** A `postgres.transaction()` call, top-level or nested. */
interface Frame {
  id: number;
  parent?: Frame;
  /** Rows its INSERTs added, when Postgres answered. */
  rows: string[];
  /** Hooks `onCommit()` took. */
  hooks: string[];
  outcome?: { ok: true } | { ok: false; error: unknown };
  /** The client of a top-level transaction. */
  client?: ClientLog;
}

class UserError extends Error {}

let handle: Awaited<ReturnType<typeof createTestPostgres>>;
let simulation: ReturnType<typeof schedulePool>;
let run = 0;

beforeAll(async () => {
  // Room for every client the transactions, the strays and the hooks check
  // out at once (see schedulePool()).
  handle = await createTestPostgres({ max: 20 });
  const { postgres } = handle;
  await postgres.query(
    'CREATE TABLE sim_rows (run integer, id text, frame integer)',
  );
});

afterAll(async () => {
  await handle[Symbol.asyncDispose]();
});

async function simulate(
  scheduler: fc.Scheduler,
  bodies: Body[],
  faults: Fault[],
) {
  const { postgres } = handle;
  simulation ??= schedulePool(postgres.getCurrentPool());
  simulation.start(scheduler, faults);
  run++;
  const frames: Frame[] = [];
  const ran: string[] = [];
  let counter = 0;
  const pending = new Set<Promise<unknown>>();
  const ignore = (promise: Promise<unknown>) => {
    pending.add(promise);
    promise.catch(() => {}).finally(() => pending.delete(promise));
  };

  const insert = async (frame: Frame) => {
    const id = `r${counter++}`;
    await postgres.query(
      sql`INSERT INTO sim_rows (run, id, frame) VALUES (${run}, ${id}, ${frame.id})`,
    );
    frame.rows.push(id);
  };

  async function perform(op: Op, frame: Frame) {
    switch (op.kind) {
      case 'insert':
        if (op.awaited) {
          await insert(frame);
        } else {
          ignore(insert(frame));
        }
        return;
      case 'fail':
        try {
          await postgres.query('SELECT 1/0');
        } catch (error) {
          if (!op.caught) {
            throw error;
          }
        }
        return;
      case 'onCommit': {
        const hook = `h${counter++}`;
        await postgres.onCommit(async () => {
          ran.push(hook);
          if (op.query) {
            await postgres.query('SELECT 1');
          }
          if (op.throws) {
            throw new UserError(hook);
          }
        });
        frame.hooks.push(hook);
        return;
      }
      case 'nested': {
        const nested = start(op.body, frame);
        if (!op.awaited) {
          ignore(nested);
          return;
        }
        try {
          await nested;
        } catch (error) {
          if (!op.caught) {
            throw error;
          }
        }
        return;
      }
      case 'throw':
        throw new UserError('throw');
    }
  }

  function start(body: Body, parent?: Frame): Promise<unknown> {
    const frame: Frame = { id: frames.length, parent, rows: [], hooks: [] };
    frames.push(frame);
    const promise = postgres.transaction(async () => {
      if (!parent) {
        frame.client = simulation.logOf(
          postgres.getCurrentTransaction()!.client,
        );
      }
      if (body.parallel) {
        await Promise.all(body.ops.map((op) => perform(op, frame)));
      } else {
        for (const op of body.ops) {
          await perform(op, frame);
        }
      }
    });
    promise.then(
      () => {
        frame.outcome = { ok: true };
      },
      (error: unknown) => {
        frame.outcome = { ok: false, error };
      },
    );
    return promise;
  }

  for (const body of bodies) {
    ignore(start(body));
  }
  await simulation.run();

  // Every transaction, query and hook is done.
  expect(pending.size).toBe(0);
  expect(frames.filter((frame) => !frame.outcome)).toEqual([]);

  const top = (frame: Frame): Frame =>
    frame.parent ? top(frame.parent) : frame;

  /** A COMMIT whose answer was lost: saved or not, the code can not know. */
  const isUnknown = (frame: Frame) =>
    !!frame.client?.queries.some(
      ({ text, fault }) => text === 'COMMIT' && fault === 'lost',
    );

  const committed = (frame: Frame) =>
    frame.outcome!.ok ||
    (frame.outcome as { error: unknown }).error instanceof CommitHookError;

  /** Its work is saved if its top-level transaction is. */
  const kept = (frame: Frame): boolean =>
    frame.parent ? frame.outcome!.ok && kept(frame.parent) : committed(frame);

  /** Like kept(), if the lost COMMIT went through. */
  const keptIfCommitted = (frame: Frame): boolean =>
    frame.parent ? frame.outcome!.ok && keptIfCommitted(frame.parent) : true;

  const rows = await simulation.direct(() =>
    postgres.all<{ id: string; frame: number }>(
      'SELECT id, frame FROM sim_rows WHERE run = $1 ORDER BY id',
      [run],
    ),
  );
  const sortedIds = (list: string[]) => [...list].sort();

  for (const transaction of frames.filter((frame) => !frame.parent)) {
    const own = frames.filter((frame) => top(frame) === transaction);
    const found = sortedIds(
      rows
        .filter((row) => own.some((frame) => frame.id === row.frame))
        .map((row) => row.id),
    );
    const label = `transaction ${transaction.id}`;
    if (isUnknown(transaction)) {
      // All of it or nothing, and no hook ran.
      expect(transaction.outcome!.ok, label).toBe(false);
      expect(
        [
          [],
          sortedIds(own.filter(keptIfCommitted).flatMap((frame) => frame.rows)),
        ],
        label,
      ).toContainEqual(found);

      for (const frame of own) {
        for (const hook of frame.hooks) {
          expect(ran, `${label}: hook ${hook}`).not.toContain(hook);
        }
      }
      continue;
    }

    expect(found, label).toEqual(
      sortedIds(own.filter(kept).flatMap((frame) => frame.rows)),
    );

    // The hooks of what was saved ran once, and no other.
    const hooks = new Set(own.flatMap((frame) => frame.hooks));

    expect(
      sortedIds(ran.filter((hook) => hooks.has(hook))),
      `${label}: hooks`,
    ).toEqual(sortedIds(own.filter(kept).flatMap((frame) => frame.hooks)));

    if (!committed(transaction)) {
      expect(
        ran.filter((hook) => hooks.has(hook)),
        label,
      ).toEqual([]);
    }
  }

  for (const client of simulation.clients) {
    // After a query failed on the way, nothing more was sent: not COMMIT, not
    // ROLLBACK. The server may still run the failed one.
    const failed = client.queries.findIndex(({ fault }) => fault !== 'none');
    if (failed !== -1) {
      expect(client.queries.slice(failed + 1), client.name).toEqual([]);
      // And it does not go back to the pool.
      expect(client.released?.destroy, client.name).toBe(true);
    }
    // A client goes back to the pool outside of a transaction.
    if (client.released && !client.released.destroy) {
      expect(client.released.status, client.name).toBe('I');
    }
  }

  // No client is still checked out, and no session has a transaction open.
  const pool = postgres.getCurrentPool();

  expect(pool.totalCount - pool.idleCount).toBe(0);

  const open = await simulation.direct(() =>
    postgres.all(
      `SELECT pid, state, query FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
        AND state LIKE 'idle in transaction%'`,
    ),
  );

  expect(open).toEqual([]);
}

test('transactions keep exactly what they say they committed', async () => {
  await fc.assert(
    fc.property(
      fc.scheduler(),
      fc.array(bodyArb, { minLength: 1, maxLength: 3, size: 'max' }),
      fc.array(faultArb, { maxLength: 80, size: 'max' }),
      simulate,
    ),
    // `check.sh traces` checks each transaction against the model, which
    // takes long for many.
    { numRuns: process.env.POSTGRES_TRACE_DIR ? 100 : 1000 },
  );
}, 120_000);
