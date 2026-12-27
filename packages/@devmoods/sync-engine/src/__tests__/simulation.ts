import * as fc from 'fast-check';

import { send } from './browser.js';

import { localStorageStore, type SyncStore } from '../store.js';

/**
 * What happens to a request on the way:
 *
 * - `refused`: it never reaches the server, the client gets a network error.
 * - `unavailable`: a proxy answers 503 without passing it on. Not 500: the
 *   server answers 500 for its own bugs, and the test must see those.
 * - `tooLarge`: a proxy answers 413 to a push without passing it on.
 * - `forbidden`: the user may not write for now: a push gets a 403.
 * - `lost`: the server does it, but the answer is lost: a network error.
 * - `twice`: the server gets it twice, e.g. retried by a proxy. The client
 *   gets the second answer.
 */
export type Fault =
  | 'none'
  | 'refused'
  | 'unavailable'
  | 'tooLarge'
  | 'forbidden'
  | 'lost'
  | 'twice';

export const faultArb: fc.Arbitrary<Fault> = fc.oneof(
  { weight: 2, arbitrary: fc.constant('none' as const) },
  fc.constantFrom(
    'refused',
    'unavailable',
    'tooLarge',
    'forbidden',
    'lost',
    'twice',
  ),
);

/** An error the network made, not the client. */
export class InjectedFault extends TypeError {
  constructor(fault: Fault) {
    super(`fetch failed (${fault})`);
  }
}

type Outcome = { response: Response } | { error: unknown };

/**
 * A network between sync clients and a real server, run by a fast-check
 * scheduler. Each request is two tasks: sending it, and giving the answer
 * to the client. The scheduler picks the order of all tasks, so a seed gives
 * the same run each time.
 *
 * The server handles one request at a time: `run()` waits for its answer
 * before it lets the next task go. So the server sees requests in the order
 * the scheduler picks, and Postgres does not add an order of its own.
 */
export function createNetwork(scheduler: fc.Scheduler) {
  const inflight = new Set<Promise<unknown>>();
  let faults: Fault[] = [];
  let sent = 0;

  /** Waits until the server has answered, and the clients have reacted. */
  async function settle() {
    do {
      await Promise.allSettled([...inflight]);
      // Lets the clients run until they wait for the network again.
      await new Promise((resolve) => setImmediate(resolve));
    } while (inflight.size);
  }

  return {
    /** The faults of the next requests, in the order they are sent. */
    setFaults(next: Fault[]) {
      faults = next;
      sent = 0;
    },

    /** A `fetch` for one device, sending requests as `user`. */
    fetch(device: string, user = device): typeof fetch {
      return async (input, init) => {
        const url = new URL(String(input));
        const method = init?.method ?? 'GET';
        const label = `${device} ${method} ${url.search || 'push'}`;
        await scheduler.schedule(Promise.resolve(), `${label}: send`);
        let fault = faults[sent++] ?? 'none';
        if (
          (fault === 'tooLarge' || fault === 'forbidden') &&
          method !== 'POST'
        ) {
          fault = 'unavailable';
        }
        const request = () =>
          send(url, {
            method,
            headers: {
              ...(init?.headers as Record<string, string>),
              'x-user': user,
            },
            body: init?.body as string | undefined,
          });

        const handle = async (): Promise<Outcome> => {
          switch (fault) {
            case 'refused':
              return { error: new InjectedFault(fault) };
            case 'unavailable':
              return { response: new Response(null, { status: 503 }) };
            case 'tooLarge':
              return { response: new Response(null, { status: 413 }) };
            case 'forbidden':
              return { response: new Response(null, { status: 403 }) };
            case 'lost':
              await request();
              return { error: new InjectedFault(fault) };
            case 'twice':
              await request();
              return { response: await request() };
            case 'none':
              return { response: await request() };
          }
        };
        const handled = handle().then(
          (outcome) => ({
            answer: scheduler.schedule(
              Promise.resolve(outcome),
              `${label}: answer (${fault})`,
            ),
          }),
          (error: unknown) => ({
            answer: scheduler.schedule(
              Promise.resolve<Outcome>({ error }),
              `${label}: answer (failed)`,
            ),
          }),
        );
        inflight.add(handled);
        const { answer } = await handled;
        inflight.delete(handled);
        const outcome = await answer;
        if ('error' in outcome) {
          throw outcome.error;
        }
        return outcome.response;
      };
    },

    /**
     * Lets the scheduler run every task, one at a time, until none is left.
     * Fails if the clients keep making tasks: they never get done.
     */
    async run(limit = 2000) {
      await settle();
      for (let count = 0; scheduler.count() > 0; count++) {
        if (count === limit) {
          throw new Error(`Still busy after ${limit} tasks`);
        }
        await scheduler.waitNext(1);
        await settle();
      }
    },
  };
}

/**
 * Web Locks for the tabs of a browser. One holder per name at a time, in the
 * order asked, like the real ones. It only uses promises, so the scheduler
 * alone picks the order.
 */
export class MemoryLocks {
  #queues = new Map<string, Promise<unknown>>();

  request<T>(name: string, callback: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(name) ?? Promise.resolve();
    const result = previous.then(callback);
    const done = result.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(name, done);
    void done.then(() => {
      if (this.#queues.get(name) === done) {
        this.#queues.delete(name);
      }
    });
    return result;
  }
}

/**
 * Stores for tabs that share `localStorage`. A write in one tab reaches the
 * other tabs of the browser as a storage event, when the scheduler lets it.
 *
 * With `async`, the stores answer with promises, like `indexedDBStore`: each
 * read and write waits for the scheduler, in the order the browser got them.
 */
export function createTabs(scheduler: fc.Scheduler, { async = false } = {}) {
  const tabs: {
    browser: string;
    tab: string;
    listener?: (spaceId?: string) => void;
  }[] = [];
  /** Per browser: the last read or write asked for. */
  const queues = new Map<string, Promise<unknown>>();

  return function store(browser: string, tab: string): SyncStore {
    const base = localStorageStore(browser);
    const self: (typeof tabs)[number] = { browser, tab };
    tabs.push(self);
    const tell = (spaceId: string) => {
      for (const other of tabs) {
        if (other !== self && other.browser === browser) {
          void scheduler
            .schedule(Promise.resolve(), `${other.tab}: storage event`)
            .then(() => other.listener?.(spaceId));
        }
      }
    };

    /** Runs `action` now, or later in the order asked for. */
    const run = <T>(label: string, action: () => T): T | Promise<T> => {
      if (!async) {
        return action();
      }
      const result = (queues.get(browser) ?? Promise.resolve()).then(() =>
        scheduler.schedule(Promise.resolve(), `${tab}: ${label}`).then(action),
      );
      queues.set(
        browser,
        result.catch(() => undefined),
      );
      return result;
    };

    const write = (spaceId: string, action: () => void) =>
      run(`write ${spaceId.slice(0, 8)}`, () => {
        action();
        tell(spaceId);
      });
    return {
      get: (spaceId) =>
        run(`read ${spaceId.slice(0, 8)}`, () => base.get(spaceId)),
      set(spaceId, value) {
        // A copy as it is now, like IndexedDB makes.
        const copy = structuredClone(value);
        return write(spaceId, () => void base.set(spaceId, copy));
      },
      delete: (spaceId) => write(spaceId, () => void base.delete(spaceId)),
      // `localStorage` answers at once.
      keys: () => run('keys', () => base.keys() as string[]),
      subscribe(listener) {
        self.listener = listener;
      },
    };
  };
}
