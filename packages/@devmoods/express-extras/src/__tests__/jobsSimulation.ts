import type * as pg from 'pg';

import { type Postgres } from '@devmoods/postgres';
import * as fc from 'fast-check';

/**
 * What happens to a query on the way to Postgres:
 *
 * - `timeout`: it is never sent, the code gets an error like pg's
 *   `query_timeout`.
 * - `lost`: Postgres runs it, and commits it when it is not in a
 *   transaction, but the answer is lost: the same error.
 */
export type Fault = 'none' | 'timeout' | 'lost';

/**
 * The faults of the next queries. In half the runs no answer is lost: the
 * trace check (`specs/jobs`) leaves out a run that loses one.
 */
export const faultsArb: fc.Arbitrary<Fault[]> = fc.oneof(
  ...[false, true].map((lost) =>
    fc.array(
      fc.oneof(
        { weight: 8, arbitrary: fc.constant('none' as const) },
        lost ? fc.constantFrom('timeout', 'lost') : fc.constant('timeout'),
      ),
      { maxLength: 100, size: 'max' },
    ),
  ),
);

/** An error the simulated network made, not Postgres. */
export class InjectedFault extends Error {
  constructor(fault: Fault) {
    super(`Query read timeout (${fault})`);
  }
}

/** A statement that can send a notification, itself or as it commits. */
const canNotify = /\bpg_notify\(|^\s*COMMIT\b/i;

type Query = (...args: unknown[]) => Promise<pg.QueryResult>;

/**
 * Runs the queries of `postgres` in the order a fast-check scheduler picks:
 * the queries of its pool, and of the clients from `connectClient()`, which
 * `LISTEN`. Each query is a task for the scheduler, and so is each
 * notification. Only one query runs at a time: `run()` waits for its answer
 * before it lets the next task go. So Postgres sees the queries in the order
 * the scheduler picks, and a seed gives the same run each time.
 *
 * Postgres sends a notification when the transaction commits, and it comes
 * on the `LISTEN` connection when Postgres gets to it. After a statement that
 * can send one, `run()` sends `SELECT 1` on each `LISTEN` connection and waits
 * for the answer before the next task: a notification of a commit that was
 * done comes before it.
 *
 * The pool must have room for every client the code checks out at once: a
 * `connect()` that waits for a free client would wait for ever.
 */
export function schedulePostgres(postgres: Postgres) {
  let scheduler: fc.Scheduler | undefined;
  /** Real work on its way: connects, queries, and clients that close. */
  const inflight = new Set<Promise<unknown>>();
  let faults: Fault[] = [];
  let sent = 0;
  let drops: boolean[] = [];
  let notified = 0;
  /** A notification can be on its way to the `LISTEN` clients. */
  let maybeNotified = false;
  let outOfModel: ((reason: string) => void) | undefined;
  /** The `LISTEN` clients that are open, with their own query. */
  const listening = new Map<pg.Client, Query>();
  const wrapped = new WeakSet<object>();

  /** Returns `promise`: the caller handles its error. */
  function track<T>(promise: Promise<T>) {
    const tracked: Promise<unknown> = Promise.allSettled([promise]).then(() =>
      inflight.delete(tracked),
    );
    inflight.add(tracked);
    return promise;
  }

  /** Waits until Postgres has answered, and the code has reacted. */
  async function settle() {
    for (;;) {
      do {
        await Promise.allSettled([...inflight]);
        // Lets the code run until it waits for the scheduler again.
        await new Promise((resolve) => setImmediate(resolve));
      } while (inflight.size);

      if (!maybeNotified) {
        return;
      }
      maybeNotified = false;
      await Promise.allSettled(
        [...listening.values()].map((query) => query('SELECT 1')),
      );
    }
  }

  /** The query of a client, through the scheduler. */
  function wrapQuery(client: pg.ClientBase, name: string, faulty: boolean) {
    const query = client.query.bind(client) as Query;
    // The backend and the LISTEN session only send text
    client.query = (async (text: string, values?: unknown) => {
      await scheduler!.schedule(
        Promise.resolve(),
        `${name}: ${text.replace(/\s+/g, ' ').slice(0, 40)}`,
      );
      const fault = faulty ? (faults[sent++] ?? 'none') : 'none';
      if (fault === 'timeout') {
        throw new InjectedFault(fault);
      }
      maybeNotified ||= canNotify.test(text);
      if (fault === 'lost') {
        // The trace check takes a statement that failed as one that did
        // not run, but for a heartbeat or a read.
        if (!/^(SELECT|UPDATE \S+ SET locked_until)\b/.test(text.trim())) {
          outOfModel!('a statement ran, but its answer was lost');
        }
        // Also when Postgres answers with an error: the code never sees it.
        await Promise.allSettled([track(query(text, values))]);
        throw new InjectedFault(fault);
      }
      return await track(query(text, values));
    }) as typeof client.query;
    return query;
  }

  let clientCount = 0;
  const pool = postgres.getCurrentPool();
  const connect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
  pool.connect = (async () => {
    const client = await track(connect());
    if (!wrapped.has(client)) {
      wrapped.add(client);
      wrapQuery(client, `client ${clientCount++}`, true);
    }
    return client;
  }) as unknown as typeof pool.connect;

  let listenCount = 0;
  const connectClient = postgres.connectClient;
  postgres.connectClient = async (options) => {
    const client = await track(connectClient(options));
    const name = `listen ${listenCount++}`;
    listening.set(client, wrapQuery(client, name, false));
    client.once('end', () => listening.delete(client));
    const end = client.end.bind(client);
    client.end = (() => track(end())) as typeof client.end;
    // Each notification is a task, or it is lost. A handler that is taken
    // off gets none of the ones still on their way.
    const handlers = new Map<
      (...args: any[]) => void,
      {
        deliver: (notification: pg.Notification) => void;
        to: (notification: pg.Notification) => void;
      }
    >();
    // Typed loosely: the events are passed on as they come
    const on = client.on.bind(client) as (
      event: string,
      handler: (...args: any[]) => void,
    ) => pg.Client;
    const off = client.off.bind(client) as typeof on;
    client.on = ((event: string, handler: (...args: any[]) => void) => {
      if (event !== 'notification') {
        return on(event, handler);
      }
      const entry = {
        to: handler,
        deliver: (notification: pg.Notification) => {
          if (drops[notified++]) {
            outOfModel!('a wakeup was lost');
            return;
          }
          void scheduler!
            .schedule(Promise.resolve(), `${name}: ${notification.channel}`)
            .then(() => entry.to(notification));
        },
      };
      handlers.set(handler, entry);
      return on(event, entry.deliver);
    }) as typeof client.on;
    client.off = ((event: string, handler: (...args: any[]) => void) => {
      const entry = handlers.get(handler);
      if (event !== 'notification' || !entry) {
        return off(event, handler);
      }
      handlers.delete(handler);
      // Only when a notification is still on its way
      /* v8 ignore next -- @preserve */
      entry.to = () => {};
      return off(event, entry.deliver);
    }) as typeof client.off;
    return client;
  };

  return {
    /** Real work the scheduler must wait for, like a change of the clock. */
    track,

    /**
     * Starts a run: the scheduler that picks the order, the faults of the
     * next queries of the pool, in the order they are sent, and which of the
     * next notifications are lost, and what to call when the run leaves
     * the model of the trace check (`specs/jobs`).
     */
    start(
      next: fc.Scheduler,
      nextFaults: Fault[],
      nextDrops: boolean[],
      nextOutOfModel: (reason: string) => void,
    ) {
      scheduler = next;
      outOfModel = nextOutOfModel;
      this.setFaults(nextFaults, nextDrops);
    },

    setFaults(nextFaults: Fault[], nextDrops: boolean[]) {
      faults = nextFaults;
      sent = 0;
      drops = nextDrops;
      notified = 0;
    },

    /**
     * Lets the scheduler run every task, one at a time, until none is left.
     * Fails if the code keeps making tasks: it never gets done.
     */
    async run(limit = 5000) {
      await settle();
      for (let count = 0; scheduler!.count() > 0; count++) {
        /* v8 ignore if -- @preserve: only when the code never gets done */
        if (count === limit) {
          throw new Error(`Still busy after ${limit} tasks`);
        }
        await scheduler!.waitNext(1);
        await settle();
      }
    },
  };
}
