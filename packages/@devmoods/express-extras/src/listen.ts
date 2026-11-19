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
    requestsPerSocket.set(
      req.socket,
      /* c8 ignore next 1 */
      (requestsPerSocket.get(req.socket) ?? 0) + 1,
    );
    res.once('finish', () => {
      /* v8 ignore next -- @preserve */
      const pending = Math.max(0, (requestsPerSocket.get(req.socket) ?? 0) - 1);
      requestsPerSocket.set(req.socket, pending);

      if (stopped && pending === 0) {
        req.socket.end();
      }
    });
  };

  function stop(): Promise<boolean> {
    return new Promise((resolve, reject) => {
      setImmediate(() => {
        stopped = true;
        if (gracePeriodMs < Infinity) {
          setTimeout(destroyAll, gracePeriodMs).unref();
        }

        server.close((e) => {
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
   * Express' `trust proxy`. The default, `'loopback, uniquelocal'`, trusts
   * loopback and private addresses. `req.ip` is then the first public address
   * in X-Forwarded-For, counted from the right. Behind Cloudflare and nginx on
   * the same server, with or without a load balancer on a private network in
   * between, that is the address Cloudflare added.
   *
   * This only holds when all traffic comes through Cloudflare. A load
   * balancer with a public address that clients can reach directly lets them
   * write X-Forwarded-For themselves, and no value here can fix that.
   *
   * `true` trusts all of X-Forwarded-For, so clients can pick their own
   * `req.ip`. It was the default before. Behind a proxy with a public
   * address, the default makes `req.ip` the proxy's address and `req.secure`
   * false. Pass that proxy's address or CIDR, like
   * `'loopback, 203.0.113.0/24'`.
   */
  trustProxy?: boolean | number | string;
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

export const DEFAULT_TRUST_PROXY = 'loopback, uniquelocal';

export const impress = (options: ExpressServerOptions = {}) => {
  return createExpressServer(express(), options);
};

export function createExpressServer(
  app: Application,
  options: ExpressServerOptions = {},
) {
  const server = http.createServer(app);
  const ctl = stoppable(
    server,
    options.gracePeriodMs ?? config.GRACE_PERIOD_MS,
  );

  const trustProxy = options.trustProxy ?? DEFAULT_TRUST_PROXY;
  if (trustProxy) {
    app.set('trust proxy', trustProxy);
  }

  let stopping = false;
  const signals = ['SIGTERM', 'SIGINT'] as const;

  function removeSignalHandlers() {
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
      // Never listened: there is nothing to drain, and onShutdown could hang on
      // connections onStart is still waiting for.
      if (server.listening) {
        await delay(config.READINESS_PERIOD_MS + 1000);
        await options.beforeShutdown?.();
        const gracefully = await ctl.stop();
        await options.onShutdown?.();
        logger.info('app shut down', {
          duration: timer.getDuration(),
          gracefully,
        });
      } else {
        logger.info('app shut down before it started listening', {
          duration: timer.getDuration(),
        });
      }
      await options.afterShutdown?.();
      removeSignalHandlers();
      process.exit(0);
    } catch (error: any) {
      logger.error(error, 'error during shutdown', {
        duration: timer.getDuration(),
      });
      removeSignalHandlers();
      process.exit(1);
    }
  }

  for (const signal of signals) {
    process.on(signal, onSignal);
  }

  const healthTypes = ['live', 'ready'] as const;
  type HealthType = (typeof healthTypes)[number];

  /* v8 ignore next -- @preserve */
  if (!app.get('__healthAttached')) {
    app.get(
      '/health/:type?',
      before(),
      route<{}, { type: HealthType }>(async (req) => {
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

          const meta = await options.healthCheck?.(type);
          return { status: 'ok', type, meta, timestamp };
        } catch (error: any) {
          logger.error(error, 'Failed health check');
          return [503, { status: 'error', timestamp }];
        }
      }),
    );

    app.set('__healthAttached', true);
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

    await options.onStart?.();
    await ctl.start(port);

    logger.info('app listening', {
      port: ctl.port,
      duration: appTimer.getDuration(),
    });
  };

  enhanced.stop = async () => {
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
