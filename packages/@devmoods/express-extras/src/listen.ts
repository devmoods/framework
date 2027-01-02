import * as diagnosticsChannel from 'node:diagnostics_channel';
import * as http from 'node:http';
import { type RequestListener, type Server } from 'node:http';
import { type Socket } from 'node:net';

import { config } from '@devmoods/config';
import { delay } from '@devmoods/fetch';
import { startTimer } from '@devmoods/observability';

import { BadRequest } from './errors.js';
import { DEFAULT_TRUST_PROXY } from './http/trustProxy.js';
import { type TrustProxyOption } from './http/types.js';
import { getLogger } from './logger.js';
import { before } from './middleware.js';
import {
  type AppResource,
  assertResources,
  assertTimeout,
  checkResources,
  runHook,
  startResource,
  stopResource,
} from './resources.js';
import { createRouter, type TypedRouter } from './router.js';
import { withDeadline } from './utils.js';

export { DEFAULT_TRUST_PROXY };

const healthAttachedApps = new WeakSet<TypedRouter>();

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

/**
 * Each step of `start()` and of the shutdown of the apps from
 * `createExpressServer()` and `impress()`, for tests that check runs of the
 * code against the model in `specs/lifecycle/resources.qnt`. The events are
 * only published while the channel has a subscriber.
 *
 * @internal The events follow the model, and can change in any version.
 */
export const resourcesTraceChannel = diagnosticsChannel.channel(
  'devmoods:express-extras:resources',
);

/** What the shutdown waited for when it goes on: the hook, or the step. */
export type ShutdownTracePhase =
  | 'delay'
  | 'beforeApp'
  | 'beforeRes'
  | 'drain'
  | 'onShutdown'
  | 'stops'
  | 'afterApp'
  | 'afterRes';

/**
 * One step of the model. The `start()` calls, and the calls of
 * `startResources()` (`run`) and `stopResources()` (`loop`), are numbered per
 * app, in the order they are made. A resource is its index in `resources`.
 */
export type ResourcesTraceStep =
  | { step: 'start'; call: number }
  | { step: 'signal' }
  | { step: 'resourceStartSettles'; run: number; ok: boolean }
  | { step: 'runRejects'; run: number }
  | { step: 'stopSettles'; loop: number; ok: boolean }
  | {
      step: 'callResumes';
      call: number;
      /** What the call waited for. */
      at: 'run' | 'onStart' | 'listen' | 'rollback';
      ok: boolean;
    }
  | {
      step: 'shutdownResumes';
      phase: ShutdownTracePhase;
      /** The resource of a `beforeShutdown()` or `afterShutdown()`. */
      resource?: number;
      ok: boolean;
    }
  /** `process.exit()`. The steps after it are not in the model. */
  | { step: 'exit'; code: number }
  /** `app.stop()`, which is not in the model, nor the steps after it. */
  | { step: 'stop' }
  /** Something that is not in the model, like a second `start()`. */
  | { step: 'outOfModel'; reason: string };

/** The state of the app just before the step. */
export interface ResourcesTraceState {
  /** The `started` array. */
  started: number[];
  /** `starting` is set. */
  starting: boolean;
  /** The signal handlers are added. */
  handlers: boolean;
  stopping: boolean;
  /** `server.listening`. */
  listening: boolean;
}

export type ResourcesTraceEvent = ResourcesTraceStep & {
  /** How many resources the app has. */
  resources: number;
  /** The app: one trace per app. */
  source: object;
  state: ResourcesTraceState;
};

export interface ExpressServerOptions {
  /**
   * Express' `trust proxy`. The default, `DEFAULT_TRUST_PROXY`, trusts
   * loopback and private addresses, so `req.ip` is the first public address
   * in X-Forwarded-For, counted from the right. Behind Cloudflare, that is the
   * client only when all traffic comes through Cloudflare, a load balancer
   * in between runs in TCP mode, and without one, nginx sets the client from
   * CF-Connecting-IP. See docs/client-ip.md. If a proxy with a
   * public address is in the chain, add its ranges here. `true` trusts all of
   * X-Forwarded-For, so clients can pick their own `req.ip`.
   */
  trustProxy?: TrustProxyOption;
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

export interface EnhancedApplication extends TypedRouter {
  start(): Promise<void>;
  stop(): Promise<boolean>;
  port: number;
  terminate(): Promise<void>;
  server: Server;
}

export const impress = (options: ExpressServerOptions = {}) => {
  return createExpressServer(createRouter(), options);
};

export function createExpressServer(
  app: TypedRouter,
  options: ExpressServerOptions = {},
) {
  const server = http.createServer(app);
  const ctl = stoppable(
    server,
    options.gracePeriodMs ?? config.GRACE_PERIOD_MS,
  );

  const appResources = options.resources ?? [];
  const healthCheckTimeoutMs = options.healthCheckTimeoutMs ?? 2000;
  // Here, not when they are used: a bad value would fail every health check,
  // or skip a stop().
  assertTimeout('healthCheckTimeoutMs', healthCheckTimeoutMs);
  assertResources(appResources);
  // The resources start() has started, in start order.
  const started: AppResource[] = [];
  let starting: Promise<void> | undefined;

  // For the trace. The model tells the resources apart by their index.
  const distinctResources = new Set(appResources).size === appResources.length;
  let startCount = 0;
  let runCount = 0;
  let loopCount = 0;
  const trace = (step: ResourcesTraceStep) => {
    if (!resourcesTraceChannel.hasSubscribers) {
      return;
    }
    const indexOf = (resource: AppResource) => appResources.indexOf(resource);
    const event: ResourcesTraceEvent = {
      ...(distinctResources
        ? step
        : { step: 'outOfModel', reason: 'a resource is in the list twice' }),
      resources: appResources.length,
      source: enhanced,
      state: {
        started: started.map(indexOf),
        starting: starting !== undefined,
        handlers: signalHandlersAdded,
        stopping,
        listening: server.listening,
      },
    };
    resourcesTraceChannel.publish(event);
  };

  async function startResources() {
    const run = runCount++;

    for (const resource of appResources) {
      try {
        await startResource(resource);
      } catch (error) {
        trace({ step: 'resourceStartSettles', run, ok: false });
        await stopResources();
        trace({ step: 'runRejects', run });
        throw error;
      }
      trace({ step: 'resourceStartSettles', run, ok: true });
      started.push(resource);
    }
  }

  /** Stops the started resources, in reverse order. False if one failed. */
  async function stopResources() {
    const loop = loopCount++;
    let ok = true;

    for (let resource = started.pop(); resource; resource = started.pop()) {
      const stopped = await stopResource(resource);
      trace({ step: 'stopSettles', loop, ok: stopped });
      ok = stopped && ok;
    }
    return ok;
  }

  const trustProxy = options.trustProxy ?? DEFAULT_TRUST_PROXY;
  app.setTrustProxy(trustProxy);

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

    trace(
      signalHandlersAdded
        ? { step: 'signal' }
        : { step: 'outOfModel', reason: 'a signal without the handlers' },
    );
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
        // /health/ready answers 503 from now on. A load balancer needs time to
        // see that, and until then it sends requests here. In development
        // there is none, and `--watch` starts the new process only when this
        // one has exited.
        const isDevelopment = config.NODE_ENV === 'development';
        await delay(isDevelopment ? 0 : config.READINESS_PERIOD_MS + 1000);
        trace({ step: 'shutdownResumes', phase: 'delay', ok: true });
        // A hook that fails is logged, and the rest still run.
        ok = await runHook('beforeShutdown', options.beforeShutdown);
        trace({ step: 'shutdownResumes', phase: 'beforeApp', ok });
        for (const resource of stopOrder) {
          const hookOk = await runHook(
            `beforeShutdown of ${resource.name}`,
            () => resource.beforeShutdown?.(),
          );
          trace({
            step: 'shutdownResumes',
            phase: 'beforeRes',
            resource: appResources.indexOf(resource),
            ok: hookOk,
          });
          ok = hookOk && ok;
        }
        const gracefully = await ctl.stop();
        trace({ step: 'shutdownResumes', phase: 'drain', ok: true });
        const onShutdownOk = await runHook('onShutdown', options.onShutdown);
        trace({
          step: 'shutdownResumes',
          phase: 'onShutdown',
          ok: onShutdownOk,
        });
        ok = onShutdownOk && ok;
        ok = (await stopResources()) && ok;
        trace({ step: 'shutdownResumes', phase: 'stops', ok: true });
        logger.info('app shut down', {
          duration: timer.getDuration(),
          gracefully,
        });
      } else {
        logger.info('app shut down before it started listening', {
          duration: timer.getDuration(),
        });
      }
      const afterShutdownOk = await runHook(
        'afterShutdown',
        options.afterShutdown,
      );
      trace({
        step: 'shutdownResumes',
        phase: 'afterApp',
        ok: afterShutdownOk,
      });
      ok = afterShutdownOk && ok;
      for (const resource of stopOrder) {
        const hookOk = await runHook(`afterShutdown of ${resource.name}`, () =>
          resource.afterShutdown?.(),
        );
        trace({
          step: 'shutdownResumes',
          phase: 'afterRes',
          resource: appResources.indexOf(resource),
          ok: hookOk,
        });
        ok = hookOk && ok;
      }
      removeSignalHandlers();
      trace({ step: 'exit', code: ok ? 0 : 1 });
      process.exit(ok ? 0 : 1);
    } catch (error: any) {
      // Also when process.exit() throws, as in a test: the check ends at
      // the exit then.
      trace({ step: 'outOfModel', reason: 'the shutdown failed' });
      logger.error(error, 'error during shutdown', {
        duration: timer.getDuration(),
      });
      removeSignalHandlers();
      process.exit(1);
    }
  }

  const healthTypes = ['live', 'ready'] as const;
  type HealthType = (typeof healthTypes)[number];

  /* v8 ignore next -- @preserve */
  if (!healthAttachedApps.has(app)) {
    // Probes come every few seconds. They get no `aid` cookie, no body
    // parser, and only the `http response` line at info level.
    const healthBefore = before({
      cookies: false,
      json: false,
      logRequestStart: false,
    });
    app.get('/health{/:type}', healthBefore, async (req) => {
      const timestamp = new Date().toISOString();

      const validateType = (type: string): type is HealthType => {
        return healthTypes.includes(type as never);
      };

      const type = (req.params.type || req.query.type || 'ready') as string;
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
        return [503, { status: 'error', timestamp }];
      }
    });

    healthAttachedApps.add(app);
  }

  const enhanced = app as EnhancedApplication;
  enhanced.server = server;

  Object.defineProperty(enhanced, 'port', {
    get(): number {
      return ctl.port;
    },
    enumerable: true,
    configurable: true,
  });

  enhanced.start = async function start() {
    const port = config.PORT;
    const call = startCount++;
    // The model has the start() that starts the resources and adds the
    // handlers, and not one while another start() runs: see check-traces.ts.
    trace(
      signalHandlersAdded || starting
        ? { step: 'outOfModel', reason: 'start() when it was started' }
        : { step: 'start', call },
    );

    // Before the resources and onStart(), so a signal during a slow start
    // still shuts down.
    const added = addSignalHandlers();
    // Resources start once, also when start() is called again.
    const first = starting == null;
    // What the call waits for, for the trace
    let at: 'run' | 'onStart' | 'listen' = 'run';
    try {
      starting ??= startResources();
      await starting;
      trace({ step: 'callResumes', call, at, ok: true });
      at = 'onStart';
      await options.onStart?.();
      trace({ step: 'callResumes', call, at, ok: true });
      at = 'listen';
      await ctl.start(port);
      trace({ step: 'callResumes', call, at, ok: true });
    } catch (error) {
      trace({ step: 'callResumes', call, at, ok: false });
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
        trace({ step: 'callResumes', call, at: 'rollback', ok: true });
      }
      throw error;
    }

    logger.info('app listening', {
      port: ctl.port,
      duration: appTimer.getDuration(),
    });
  };

  enhanced.stop = async () => {
    trace({ step: 'stop' });
    try {
      return await ctl.stop();
    } finally {
      removeSignalHandlers();
    }
  };

  enhanced.terminate = function terminate() {
    return onSignal('SIGTERM');
  };

  return enhanced;
}
