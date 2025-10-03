import * as http from 'node:http';
import { type RequestListener, type Server } from 'node:http';
import { type Socket } from 'node:net';

import { config } from '@devmoods/config';
import { delay } from '@devmoods/fetch';
import { startTimer } from '@devmoods/observability';
import { type Application } from 'express';

import { BadRequest } from './errors.js';
import { getLogger } from './logger.js';
import { route } from './middleware.js';
import { envPort } from './utils.js';

const logger = getLogger('http');

const appTimer = startTimer();

interface StoppableServer extends Server {
  inspect(): Record<string, any>;
  stop(): Promise<boolean>;
}

export function stoppable(
  server: Server,
  grace: number = Infinity,
): StoppableServer {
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
      (requestsPerSocket.get(req.socket) ?? 0) + 1,
    );
    res.once('finish', () => {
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
        if (grace < Infinity) {
          setTimeout(destroyAll, grace).unref();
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

  // @ts-expect-error attach stop
  server.stop = stop;
  // @ts-expect-error attach inspect
  server.inspect = () => {
    return {
      sockets: requestsPerSocket.size,
    };
  };
  return server as StoppableServer;
}

export interface ExpressServerOptions {
  trustProxy?: boolean | number | string;
  onStart?(): Promise<void> | void;
  onShutdown?(): Promise<void> | void;
  beforeShutdown?(): Promise<void> | void;
  healthCheck?(type?: 'live' | 'ready'): Promise<unknown>;
}

export interface EnhancedApplication extends Application {
  start(): Promise<void>;
  stop(): Promise<boolean>;
  port: number;
  terminate(): Promise<void>;
  server: StoppableServer;
}

export { createExpressServer as impress };

export function createExpressServer(
  app: Application,
  options: ExpressServerOptions = {},
) {
  const server = stoppable(http.createServer(app), config.GRACE_PERIOD_MS);

  if (options.trustProxy ?? true) {
    app.set('trust proxy', options.trustProxy);
  }

  let stopping = false;

  async function onSignal(signal: string) {
    if (stopping) {
      return;
    }

    stopping = true;
    const timer = startTimer();

    try {
      logger.info(`app shutting down due to ${signal}`);
      await delay(config.READINESS_PERIOD_MS + 1000);
      await options.beforeShutdown?.();
      const gracefully = await server.stop();
      await options.onShutdown?.();
      logger.info('app shut down', {
        duration: timer.getDuration(),
        gracefully,
      });
      process.exit(0);
    } catch (error: any) {
      logger.error(error, 'error during shutdown', {
        duration: timer.getDuration(),
      });
      process.exit(1);
    }
  }

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, onSignal);
  }

  const healthTypes = ['live', 'ready'] as const;
  type HealthType = (typeof healthTypes)[number];

  if (!app.get('__healthAttached')) {
    app.get(
      '/health/:type?',
      route<{}, { type: HealthType }>(async (req) => {
        const timestamp = new Date().toISOString();

        const validateType = (type: string): type is HealthType => {
          return healthTypes.includes(type as never);
        };

        const type = req.params.type || req.query.type || 'ready';
        if (!validateType(type)) {
          throw BadRequest('Invalid health type');
        }

        try {
          if (stopping) {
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
      const address = enhanced.server.address();
      if (address == null) {
        throw new Error('address is null, server not listening?');
      }
      /* c8 ignore next 3 */
      if (typeof address === 'string') {
        throw new Error('address was a string, should not happen');
      }
      return address.port;
    },
    enumerable: true,
    configurable: true,
  });

  enhanced.start = async function start() {
    const port = app.get('port') ?? envPort(0);

    const promise = new Promise<void>((resolve) => {
      server.listen(port, () => {
        logger.info('app listening', {
          port: enhanced.port,
          duration: appTimer.getDuration(),
        });
        resolve();
      });
    });

    await options.onStart?.();
    return promise;
  };

  enhanced.stop = () => {
    return server.stop();
  };

  enhanced.terminate = function terminate() {
    return onSignal('SIGTERM');
  };

  return enhanced;
}
