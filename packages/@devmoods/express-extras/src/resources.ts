import { type Postgres } from '@devmoods/postgres';

import { type JobWorker } from './jobs.js';
import { getLogger } from './logger.js';
import { closeRedis, connectRedis, type RedisClient } from './redis.js';
import { MAX_TIMEOUT_MS, withDeadline } from './utils.js';

// Not 'http': withResources() also runs outside a server, in manage commands.
const logger = getLogger('resources');

/**
 * Something the app opens at start and closes at shutdown, like a database
 * pool, a Redis client or a job worker. Give them to `impress({ resources })`
 * or `withResources()` in the order they start. They stop in the reverse
 * order.
 */
export interface AppResource {
  /** Used in logs. */
  name: string;
  /**
   * Called by `app.start()` (before the app listens) or `withResources()`
   * (before `fn`), in list order. When one fails, the ones that started are
   * stopped again (reverse order).
   */
  start?(): Promise<void> | void;
  /**
   * Called by `/health`. All run at the same time, inside one deadline
   * (`healthCheckTimeoutMs`).
   */
  healthCheck?(type: 'live' | 'ready'): Promise<unknown>;
  /**
   * At shutdown, before the server drains: stop taking new work, like
   * closing event streams.
   */
  beforeShutdown?(): Promise<void> | void;
  /** At shutdown, after the server is drained. One at a time. */
  stop?(): Promise<void> | void;
  /** Deadline for `stop()`. When it is up, `destroy()` is called. No deadline by default. */
  stopTimeoutMs?: number;
  /** Called when `stop()` fails or is not done in `stopTimeoutMs`. */
  destroy?(): void;
  /** Last, after all `stop()` calls, like flushing Sentry. */
  afterShutdown?(): Promise<void> | void;
}

/** Pings with `SELECT 1`, and ends the pools at shutdown. */
function postgres(pg: Postgres): AppResource {
  return {
    name: 'postgres',
    healthCheck: () => pg.query('SELECT 1'),
    stop: () => pg.end(),
  };
}

/**
 * Connects at start (gives up after `connectTimeoutMs`), pings, and closes at
 * shutdown (destroys the client after `stopTimeoutMs`).
 */
function redis(
  client: RedisClient,
  {
    connectTimeoutMs = 10_000,
    stopTimeoutMs = 5000,
  }: { connectTimeoutMs?: number; stopTimeoutMs?: number } = {},
): AppResource {
  assertTimeout('resources.redis: connectTimeoutMs', connectTimeoutMs);
  assertTimeout('resources.redis: stopTimeoutMs', stopTimeoutMs);
  return {
    name: 'redis',
    start: () => connectRedis(client, { timeoutMs: connectTimeoutMs }),
    healthCheck: () => client.ping(),
    async stop() {
      if (!(await closeRedis(client, { timeoutMs: stopTimeoutMs }))) {
        throw new Error(
          `redis: not closed in ${stopTimeoutMs} ms, the client was destroyed`,
        );
      }
    },
  };
}

/**
 * Starts a job worker, and stops it at shutdown. The worker waits for the jobs
 * that run; after `stopTimeoutMs` the app goes on without it. A job that is
 * cut off runs again later.
 */
function worker(
  jobWorker: JobWorker,
  { stopTimeoutMs = 10_000 }: { stopTimeoutMs?: number } = {},
): AppResource {
  return {
    name: 'worker',
    start: () => jobWorker.start(),
    stop: () => jobWorker.stop(),
    stopTimeoutMs,
  };
}

export const resources = { postgres, redis, worker };

/**
 * Starts `list` in order, runs `fn`, and shuts them down again, also when `fn`
 * throws: `beforeShutdown`, `stop` (reverse order), `afterShutdown`. For code
 * that runs once and ends, like a management command. A resource that fails
 * to start stops the ones that started, and `fn` does not run.
 *
 * Throws the error of `fn`. When `fn` went well but a resource did not shut
 * down cleanly, throws an error that names it (the cause is logged).
 */
export async function withResources<T>(
  list: AppResource[],
  fn: () => Promise<T> | T,
): Promise<T> {
  assertResources(list);
  const started: AppResource[] = [];
  let result: T;
  try {
    for (const resource of list) {
      await startResource(resource);
      started.push(resource);
    }
  } catch (error) {
    // Like a failed app.start(): only stop() runs.
    await shutDown(started, ['stop']);
    throw error;
  }
  try {
    result = await fn();
  } catch (error) {
    await shutDown(started);
    throw error;
  }
  const failed = await shutDown(started);
  if (failed.length > 0) {
    throw new Error(`Shutdown of ${failed.join(', ')} failed, see the log`);
  }
  return result;
}

/** Runs `hooks` of `started`, last first. Returns the names that failed. */
async function shutDown(
  started: AppResource[],
  hooks: ('beforeShutdown' | 'stop' | 'afterShutdown')[] = [
    'beforeShutdown',
    'stop',
    'afterShutdown',
  ],
) {
  const failed = new Set<string>();
  const stopOrder = [...started].reverse();
  for (const hook of hooks) {
    for (const resource of stopOrder) {
      const ok =
        hook === 'stop'
          ? await stopResource(resource)
          : await runHook(`${hook} of ${resource.name}`, () =>
              resource[hook]?.(),
            );
      if (!ok) {
        failed.add(resource.name);
      }
    }
  }
  return [...failed];
}

/** Checks the options of the resources, so a bad value fails early. */
export function assertResources(list: AppResource[]) {
  for (const resource of list) {
    if (resource.stopTimeoutMs != null) {
      assertTimeout(
        `stopTimeoutMs of ${resource.name}`,
        resource.stopTimeoutMs,
      );
    }
  }
}

export function assertTimeout(name: string, ms: number) {
  if (!(ms >= 0 && ms <= MAX_TIMEOUT_MS)) {
    throw new RangeError(
      `${name} must be from 0 to ${MAX_TIMEOUT_MS}, got ${ms}`,
    );
  }
}

/** Runs a shutdown hook, if there is one. Errors are logged; returns false then. */
export async function runHook(
  name: string,
  hook: (() => Promise<void> | void) | undefined,
) {
  try {
    await hook?.();
    return true;
  } catch (error) {
    logger.error(error as Error, `${name} failed`);
    return false;
  }
}

/** Runs the hook of each resource that has it. Returns false if any failed. */
export async function runResourceHooks(
  list: AppResource[],
  hook: 'beforeShutdown' | 'afterShutdown',
) {
  let ok = true;
  for (const resource of list) {
    ok =
      (await runHook(`${hook} of ${resource.name}`, () =>
        resource[hook]?.(),
      )) && ok;
  }
  return ok;
}

/**
 * Starts one resource. When it fails, it logs which one, and throws the same
 * error.
 */
export async function startResource(resource: AppResource) {
  try {
    await resource.start?.();
  } catch (error) {
    logger.error(error as Error, `start of ${resource.name} failed`);
    throw error;
  }
}

/**
 * Stops one resource, inside its deadline. On failure or timeout it is
 * logged and destroyed. Returns false if it did not stop cleanly.
 */
export async function stopResource(resource: AppResource) {
  if (!resource.stop) {
    return true;
  }
  const stop = async () => resource.stop!();
  try {
    await (resource.stopTimeoutMs == null
      ? stop()
      : withDeadline(stop, resource.stopTimeoutMs));
    return true;
  } catch (error) {
    logger.error(error as Error, `stop of ${resource.name} failed`);
    try {
      resource.destroy?.();
    } catch (destroyError) {
      logger.error(destroyError as Error, `destroy of ${resource.name} failed`);
    }
    return false;
  }
}

/** Runs all health checks at the same time, inside one deadline. */
export async function checkResources(
  list: AppResource[],
  type: 'live' | 'ready',
) {
  await Promise.all(
    list.map(async (resource) => {
      try {
        await resource.healthCheck?.(type);
      } catch (error) {
        throw new Error(`Health check of ${resource.name} failed`, {
          cause: error,
        });
      }
    }),
  );
}
