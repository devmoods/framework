import * as http from 'node:http';
import { type RequestListener, type Server } from 'node:http';
import { type Socket } from 'node:net';

import { delay } from '@devmoods/fetch';
import { startTimer } from '@devmoods/observability';
import { type Application } from 'express';

import { config } from './config.js';
import { BadRequest } from './errors.js';
import { getLogger } from './logger.js';
import { route } from './middleware.js';
import { envPort } from './utils.js';
import { validateQuery } from './validate.js';

const logger = getLogger('http');

const appTimer = startTimer();

const READINESS_PERIOD = config.value.READINESS_PERIOD_MS;
const GRACE_PERIOD = config.value.GRACE_PERIOD_MS;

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
    requestsPerSocket.set(req.socket, requestsPerSocket.get(req.socket)! + 1);
    res.once('finish', () => {
      const pending = requestsPerSocket.get(req.socket)! - 1;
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

interface ExpressServerOptions {
  onShutdown?(): Promise<void> | void;
  beforeShutdown?(): Promise<void> | void;
  healthCheck?(type?: 'live' | 'ready'): Promise<unknown>;
}

export function createExpressServer(
  app: Application,
  options: ExpressServerOptions = {},
) {
  const server = stoppable(http.createServer(app), GRACE_PERIOD);

  let stopping = false;

  async function onSignal(signal: string) {
    if (stopping) {
      return;
    }

    stopping = true;
    const timer = startTimer();

    try {
      logger.info(`app shutting down due to ${signal}`);
      await delay(READINESS_PERIOD + 1000);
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
      validateQuery({
        type: 'object',
        properties: {
          type: { type: 'string', enum: ['live', 'ready'] },
        },
      }),
      route<{}, { type: HealthType }>(async (req) => {
        const timestamp = new Date().toISOString();

        try {
          if (stopping) {
            throw new Error();
          }

          const validateType = (type: string): type is HealthType => {
            return healthTypes.includes(type as never);
          };

          const type = req.params.type || req.query.type || 'ready';
          if (!validateType(type)) {
            throw BadRequest('Invalid health type');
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

  return {
    start() {
      const port = app.get('port') ?? envPort(0);
      return new Promise<void>((resolve) => {
        server.listen(port, () => {
          logger.info('app listening', {
            port: this.port,
            duration: appTimer.getDuration(),
          });
          resolve();
        });
      });
    },
    stop() {
      return server.stop();
    },
    terminate() {
      return onSignal('SIGTERM');
    },
    get port(): number {
      const address = server.address();
      if (address == null || typeof address === 'string') {
        throw new Error('address was a string, should not happen');
      }
      return address.port;
    },
  };
}
