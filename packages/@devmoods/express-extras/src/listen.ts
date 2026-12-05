import * as http from 'node:http';
import { type RequestListener, type Server } from 'node:http';
import { type Socket } from 'node:net';

import { config } from '@devmoods/config';
import { delay } from '@devmoods/fetch';
import { startTimer } from '@devmoods/observability';
import express, { type Application } from 'express';

import { BadRequest } from './errors.js';
import { getLogger } from './logger.js';
import { before, route } from './middleware.js';
import {
  type AppResource,
  assertTimeout,
  checkResources,
  runHook,
  runResourceHooks,
  stopResource,
} from './resources.js';
import { withDeadline } from './utils.js';

const logger = getLogger('http');

const appTimer = startTimer();

export function stoppable(server: Server, gracePeriodMs: number = Infinity) {
  let stopped = false;
  let gracefully = true;

  const requestsPerSocket = new Map<Socket, number>();

  const onConnection = (socket: Socket) => {
    requestsPerSocket.set(socket, 0);
    socket.once('close', () => requestsPerSocket.delete(socket));
  };

  const onRequest: RequestListener = (req, res) => {
    const { socket } = req;
    requestsPerSocket.set(
      socket,
      /* c8 ignore next 1 */
      (requestsPerSocket.get(socket) ?? 0) + 1,
    );
    const onDone = () => {
      res.off('finish', onDone);
      res.off('close', onDone);
      if (!requestsPerSocket.has(socket)) {
        return;
      }
      /* v8 ignore next -- @preserve */
      const pending = Math.max(0, (requestsPerSocket.get(socket) ?? 0) - 1);
      requestsPerSocket.set(socket, pending);

      if (stopped && pending === 0) {
        socket.end();
      }
    };
    res.once('finish', onDone);
    res.once('close', onDone);
  };

  function stop(): Promise<boolean> {
    return new Promise((resolve, reject) => {
      setImmediate(() => {
        stopped = true;
        const destroyTimer =
          gracePeriodMs < Infinity
            ? setTimeout(destroyAll, gracePeriodMs).unref()
            : undefined;

        server.close((e) => {
          clearTimeout(destroyTimer);
          if (e) {
            return reject(e);
          }
          resolve(gracefully);
        });

        for (const [socket, requests] of requestsPerSocket) {
          if (requests === 0) {
            socket.end();
          }
        }
      });
    });
  }

  function destroyAll() {
    gracefully = false;

    for (const socket of requestsPerSocket.keys()) {
      socket.end();
    }

    setImmediate(() => {
      for (const socket of requestsPerSocket.keys()) {
        socket.destroy();
      }
    });
  }

  server.on('connection', onConnection);
  server.on('request', onRequest);

  const getPort = () => {
    const address = server.address();
    if (address == null) {
      throw new Error('address is null, server not listening?');
    }

    /* v8 ignore next -- @preserve */
    if (typeof address === 'string') {
      throw new Error('address was a string, should not happen');
    }

    return address.port;
  };

  const start = (port: number = 0) => {
    return new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        server.off('listening', onListening);
        server.off('error', onError);
      };
      const onListening = () => {
        cleanup();
        resolve();
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };

      server.once('listening', onListening);
      server.once('error', onError);

      try {
        stopped = false;
        gracefully = true;
        server.listen(port);
      } catch (error) {
        cleanup();
        reject(error);
      }
    });
  };

  const inspect = () => {
    return {
      sockets: requestsPerSocket.size,
      requests: Array.from(requestsPerSocket.values()).reduce(
        (acc, curr) => acc + curr,
        0,
      ),
    };
  };

  return {
    start,
    stop,
    inspect,
    get port() {
      return getPort();
    },
  };
}

export interface ExpressServerOptions {
  /**
   * Express' `trust proxy`. The default, `DEFAULT_TRUST_PROXY`, trusts
   * loopback and private addresses, so `req.ip` is the first public address
   * in X-Forwarded-For, counted from the right. Behind Cloudflare, that is the
   * client only when all traffic comes through Cloudflare, a load balancer
   * in between runs in TCP mode, and without one, nginx sets the client from
   * CF-Connecting-IP. See "Client IP" in the README. If a proxy with a
   * public address is in the chain, add its ranges here. `true` trusts all of
   * X-Forwarded-For, so clients can pick their own `req.ip`.
   */
  trustProxy?: boolean | number | string;
  /**
   * Started by `start()` in list order, before `onStart()`. At shutdown,
   * stopped in the reverse order, after `onShutdown()`. See `AppResource`.
   */
  resources?: AppResource[];
  /** Deadline for `healthCheck()` and the health checks of `resources`. Default 2000. */
  healthCheckTimeoutMs?: number;
  onStart?(): Promise<void> | void;
  onShutdown?(): Promise<void> | void;
  beforeShutdown?(): Promise<void> | void;
  afterShutdown?(): Promise<void> | void;
  healthCheck?(type?: 'live' | 'ready'): Promise<unknown>;
  gracePeriodMs?: number;
}

export interface EnhancedApplication extends Application {
  start(): Promise<void>;
  stop(): Promise<boolean>;
  port: number;
  terminate(): Promise<void>;
  server: Server;
}

/**
 * Default `trust proxy`: loopback and private addresses. Add the ranges of a
 * public proxy to it, like `${DEFAULT_TRUST_PROXY}, 173.245.48.0/20`.
 */
export const DEFAULT_TRUST_PROXY = 'loopback, uniquelocal';

export const impress = (options: ExpressServerOptions = {}) => {
  return createExpressServer(express(), options);
};

export function createExpressServer(
  app: Application,
  options: ExpressServerOptions = {},
) {
  const server = http.createServer(app);
  const lifecycle = createLifecycle(server, options);

  const trustProxy = options.trustProxy ?? DEFAULT_TRUST_PROXY;
  app.set('trust proxy', trustProxy);

  /* v8 ignore next -- @preserve */
  if (!app.get('__healthAttached')) {
    app.get(
      '/health{/:type}',
      before(),
      route<{}, { type: string }>(async (req) => {
        const type = (req.params.type || req.query.type || 'ready') as string;
        return lifecycle.health(type);
      }),
    );

    app.set('__healthAttached', true);
  }

  const enhanced = app as EnhancedApplication;
  enhanced.server = server;

  Object.defineProperty(enhanced, 'port', {
    get(): number {
      return lifecycle.port;
    },
    enumerable: true,
    configurable: true,
  });

  enhanced.start = lifecycle.start;
  enhanced.stop = lifecycle.stop;
  enhanced.terminate = lifecycle.terminate;

  return enhanced;
}

/**
 * Options of `createLifecycle()`: all of `impress()` but `trustProxy`.
 */
export type LifecycleOptions = Omit<ExpressServerOptions, 'trustProxy'>;

/**
 * Start, health and shutdown of an HTTP server and its resources, for any
 * framework. `impress()` on Express and on Hono use it.
 */
export function createLifecycle(
  server: Server,
  options: LifecycleOptions = {},
) {
  const ctl = stoppable(
    server,
    options.gracePeriodMs ?? config.GRACE_PERIOD_MS,
  );

  const appResources = options.resources ?? [];
  const healthCheckTimeoutMs = options.healthCheckTimeoutMs ?? 2000;
  // Here, not when they are used: a bad value would fail every health check,
  // or skip a stop().
  assertTimeout('healthCheckTimeoutMs', healthCheckTimeoutMs);
  for (const resource of appResources) {
    if (resource.stopTimeoutMs != null) {
      assertTimeout(
        `stopTimeoutMs of ${resource.name}`,
        resource.stopTimeoutMs,
      );
    }
  }
  // The resources start() has started, in start order.
  const started: AppResource[] = [];
  let starting: Promise<void> | undefined;

  async function startResources() {
    for (const resource of appResources) {
      try {
        await resource.start?.();
      } catch (error) {
        await stopResources();
        throw error;
      }
      started.push(resource);
    }
  }

  /** Stops the started resources, in reverse order. False if one failed. */
  async function stopResources() {
    let ok = true;
    for (let resource = started.pop(); resource; resource = started.pop()) {
      ok = (await stopResource(resource)) && ok;
    }
    return ok;
  }

  let stopping = false;
  let signalHandlersAdded = false;
  const signals = ['SIGTERM', 'SIGINT'] as const;

  // Added by start(), so an app that is only built (tests, manage commands)
  // adds no process listeners.
  function addSignalHandlers() {
    if (signalHandlersAdded) {
      return false;
    }
    signalHandlersAdded = true;
    for (const signal of signals) {
      process.on(signal, onSignal);
    }
    return true;
  }

  function removeSignalHandlers() {
    signalHandlersAdded = false;
    for (const signal of signals) {
      process.off(signal, onSignal);
    }
  }

  async function onSignal(signal: string) {
    if (stopping) {
      return;
    }

    stopping = true;
    const timer = startTimer();

    try {
      logger.info(`app shutting down due to ${signal}`);
      let ok = true;
      // Stop order, so the last started is the first stopped.
      const stopOrder = [...started].reverse();
      // Never listened: there is nothing to drain, and onShutdown could hang on
      // connections onStart is still waiting for.
      if (server.listening) {
        await delay(config.READINESS_PERIOD_MS + 1000);
        // A hook that fails is logged, and the rest still run.
        ok = await runHook('beforeShutdown', options.beforeShutdown);
        ok = (await runResourceHooks(stopOrder, 'beforeShutdown')) && ok;
        const gracefully = await ctl.stop();
        ok = (await runHook('onShutdown', options.onShutdown)) && ok;
        ok = (await stopResources()) && ok;
        logger.info('app shut down', {
          duration: timer.getDuration(),
          gracefully,
        });
      } else {
        logger.info('app shut down before it started listening', {
          duration: timer.getDuration(),
        });
      }
      ok = (await runHook('afterShutdown', options.afterShutdown)) && ok;
      ok = (await runResourceHooks(stopOrder, 'afterShutdown')) && ok;
      removeSignalHandlers();
      process.exit(ok ? 0 : 1);
    } catch (error: any) {
      logger.error(error, 'error during shutdown', {
        duration: timer.getDuration(),
      });
      removeSignalHandlers();
      process.exit(1);
    }
  }

  const healthTypes = ['live', 'ready'] as const;
  type HealthType = (typeof healthTypes)[number];

  /**
   * The answer to `/health/:type`, as `route()` takes it. Throws `BadRequest`
   * for an unknown type.
   */
  async function health(type: string) {
    const timestamp = new Date().toISOString();

    const validateType = (value: string): value is HealthType => {
      return healthTypes.includes(value as never);
    };

    if (!validateType(type)) {
      throw BadRequest('Invalid health type');
    }

    try {
      if (stopping && type === 'ready') {
        throw new Error('The server is shutting down');
      }

      const [meta] = await withDeadline(
        () =>
          Promise.all([
            options.healthCheck?.(type),
            checkResources(appResources, type),
          ]),
        healthCheckTimeoutMs,
      );
      return { status: 'ok', type, meta, timestamp };
    } catch (error: any) {
      logger.error(error, 'Failed health check');
      return [503, { status: 'error', timestamp }] as [
        number,
        Record<string, unknown>,
      ];
    }
  }

  async function start() {
    const port = config.PORT;

    // Before the resources and onStart(), so a signal during a slow start
    // still shuts down.
    const added = addSignalHandlers();
    // Resources start once, also when start() is called again.
    const first = starting == null;
    try {
      starting ??= startResources();
      await starting;
      await options.onStart?.();
      await ctl.start(port);
    } catch (error) {
      // Keep handlers an earlier start() added. A shutdown that is running
      // removes them when it is done.
      if (added && !stopping) {
        removeSignalHandlers();
      }
      // Only the call that started the resources stops them: they may serve
      // an app that an earlier start() got listening.
      if (first) {
        starting = undefined;
        await stopResources();
      }
      throw error;
    }

    logger.info('app listening', {
      port: ctl.port,
      duration: appTimer.getDuration(),
    });
  }

  async function stop() {
    try {
      return await ctl.stop();
    } finally {
      removeSignalHandlers();
    }
  }

  function terminate() {
    return onSignal('SIGTERM');
  }

  return {
    start,
    stop,
    terminate,
    health,
    get port() {
      return ctl.port;
    },
  };
}
