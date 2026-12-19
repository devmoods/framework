import type * as pg from 'pg';

import * as fc from 'fast-check';

/**
 * What happens to a query on the way to Postgres:
 *
 * - `timeout`: it is never sent, the client gets an error like pg's
 *   `query_timeout`.
 * - `lost`: Postgres runs it, but the answer is lost: the same error. For a
 *   COMMIT, the transaction is then saved, but the code can not know it.
 */
export type Fault = 'none' | 'timeout' | 'lost';

export const faultArb: fc.Arbitrary<Fault> = fc.oneof(
  { weight: 8, arbitrary: fc.constant('none' as const) },
  fc.constantFrom('timeout', 'lost'),
);

/** An error the simulated network made, not Postgres. */
export class InjectedFault extends Error {
  constructor(fault: Fault) {
    super(`Query read timeout (${fault})`);
  }
}

/** What a checkout of a client did, for the checks after a run. */
export interface ClientLog {
  name: string;
  /** Each query the code asked for, in order, with its fault. */
  queries: { text: string; fault: Fault }[];
  /** Set when the client was given back to the pool. */
  released?: { destroy: boolean; status: string };
}

/**
 * Runs the queries of a pg pool in the order a fast-check scheduler picks.
 * Each query, and each `connect()`, is a task for the scheduler. Only one
 * runs at a time:
 * `run()` waits for its answer before it lets the next task go. So Postgres
 * sees the queries in the order the scheduler picks, and a seed gives the
 * same run each time.
 *
 * The pool must have room for every client the code checks out at once:
 * a `connect()` that waits for a free client would wait for ever.
 */
export function schedulePool(pool: pg.Pool) {
  let scheduler: fc.Scheduler | undefined;
  /** Real work on its way: connects, queries, and clients that close. */
  const inflight = new Set<Promise<unknown>>();
  let faults: Fault[] = [];
  let sentCount = 0;
  let checkoutCount = 0;
  let direct = false;
  const clients: ClientLog[] = [];

  const track = <T>(promise: Promise<T>) => {
    const tracked = promise.finally(() => inflight.delete(tracked));
    // The caller handles the error.
    tracked.catch(() => {});
    inflight.add(tracked);
    return promise;
  };

  /** Waits until Postgres has answered, and the code has reacted. */
  async function settle() {
    do {
      await Promise.allSettled([...inflight]);
      // Lets the code run until it waits for the scheduler again.
      await new Promise((resolve) => setImmediate(resolve));
    } while (inflight.size);
  }

  const logs = new WeakMap<pg.PoolClient, ClientLog>();
  const wrapped = new WeakSet<pg.PoolClient>();

  /** The query of a client, through the scheduler. Once per client. */
  function wrapQuery(client: pg.PoolClient) {
    wrapped.add(client);
    const query = client.query.bind(client) as (
      ...args: unknown[]
    ) => Promise<pg.QueryResult>;
    // Connection.query() passes a string, or an object with the text
    client.query = (async (
      config: string | { text: string },
      values?: unknown,
    ) => {
      if (direct) {
        return await query(config, values);
      }
      const text = typeof config === 'string' ? config : config.text;
      const log = logs.get(client)!;
      await scheduler!.schedule(
        Promise.resolve(),
        `${log.name}: ${text.replace(/\s+/g, ' ').slice(0, 40)}`,
      );
      const fault = faults[sentCount++] ?? 'none';
      log.queries.push({ text, fault });
      if (fault === 'timeout') {
        throw new InjectedFault(fault);
      }
      if (fault === 'lost') {
        // Also when Postgres answers with an error: the client never sees it.
        await track(query(config, values)).catch(() => {});
        throw new InjectedFault(fault);
      }
      return await track(query(config, values));
    }) as typeof client.query;
  }

  /** A checkout of a client. The pool gives it a new `release()` each time. */
  function checkout(client: pg.PoolClient) {
    if (!wrapped.has(client)) {
      wrapQuery(client);
    }
    const log: ClientLog = { name: `checkout ${checkoutCount++}`, queries: [] };
    clients.push(log);
    logs.set(client, log);
    const release = client.release.bind(client);
    client.release = (destroy?: boolean | Error) => {
      logs.delete(client);
      log.released = {
        destroy: !!destroy,
        status: (
          client as unknown as { getTransactionStatus(): string }
        ).getTransactionStatus(),
      };
      // The pool closes the client. Its session, with what it had open, is
      // gone on the server when it has closed.
      if (destroy) {
        void track(new Promise((resolve) => client.once('end', resolve)));
      }
      release(destroy);
    };
    return client;
  }

  // A connect is a task too: two new connections can be done in either
  // order, and the first one would send its query first.
  const connect = pool.connect.bind(pool) as () => Promise<pg.PoolClient>;
  pool.connect = (async () => {
    if (!direct) {
      await scheduler!.schedule(Promise.resolve(), 'connect');
    }
    return checkout(await track(connect()));
  }) as unknown as typeof pool.connect;

  return {
    clients,

    /** The log of the checkout the client is in now. */
    logOf: (client: pg.PoolClient) => logs.get(client),

    /**
     * Starts a run: the scheduler that picks the order, and the faults of
     * the next queries, in the order they are sent.
     */
    start(next: fc.Scheduler, nextFaults: Fault[]) {
      scheduler = next;
      faults = nextFaults;
      sentCount = 0;
      clients.length = 0;
    },

    /** Runs `callback` with queries that skip the scheduler and the faults. */
    async direct<T>(callback: () => Promise<T>) {
      direct = true;
      try {
        return await callback();
      } finally {
        direct = false;
      }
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
