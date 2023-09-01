import { delay } from '@devmoods/fetch';
import { createTerminus } from '@godaddy/terminus';
import type { Application } from 'express';
import * as http from 'node:http';
import type { RequestListener, Server } from 'node:http';
import type { Socket } from 'node:net';

import { getLogger } from './logger.js';
import { route } from './middleware.js';
import { readEnv } from './utils.js';

const logger = getLogger('http');

const READINESS_PERIOD_MS = readEnv.number('READINESS_PERIOD_MS', 0);
const FORCE_EXIT_TIMEOUT = readEnv.number('FORCE_EXIT_TIMEOUT', 5000);

/**
 * Listen on the given port and setup proper signal
 * handlers for terminating the process gracefully.
 */
export function listen(
  server: Server,
  options: {
    port: number;
    onShutdown?: () => void | Promise<void>;
    healthCheck?: () => Promise<unknown>;
  },
) {
  createTerminus(server, {
    timeout: FORCE_EXIT_TIMEOUT,
    signals: ['SIGTERM', 'SIGINT'],
    async onShutdown() {
      logger.info('app shutting down');
    },
    beforeShutdown() {
      return new Promise((resolve) => {
        setTimeout(resolve, READINESS_PERIOD_MS + 1000);
      });
    },
    async onSignal() {
      logger.info('app received shutdown signal');
      await options?.onShutdown?.();
    },
    async onSendFailureDuringShutdown() {
      logger.info('app sent service not available message to client');
    },
    healthChecks: {
      '/health': async ({ state }) => {
        if (state.isShuttingDown) {
          return false;
        }

        try {
          const meta = await options?.healthCheck?.();
          return {
            meta,
            timestamp: new Date().toISOString(),
          };
        } catch (error: any) {
          logger.error(error, 'health check failed');
          throw error;
        }
      },
      verbatim: true,
    },
  });

  const port = options.port;

  server.listen(port, () => {
    logger.info('app listening', { port });
  });
}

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
  // @ts-ignore
  server.stop = stop;
  // @ts-ignore
  server.inspect = () => {
    return {
      sockets: requestsPerSocket.size,
    };
  };
  return server as StoppableServer;
}

interface ExpressServerOptions {
  onShutdown?(): Promise<void> | void;
  healthCheck?(): Promise<unknown>;
}

export function createExpressServer(
  app: Application,
  options: ExpressServerOptions = {},
) {
  const server = stoppable(http.createServer(app), 30000);

  let stopping = false;

  async function onSignal(signal: string) {
    if (stopping) {
      return;
    }

    stopping = true;

    try {
      await delay(2000);
      await server.stop();
      logger.info(`app shutting down due to ${signal}`);
      await options.onShutdown?.();
      process.exit(0);
    } catch (error: any) {
      logger.error(error, 'error during shutdown');
      process.exit(1);
    }
  }

  for (const signal of ['SIGTERM', 'SIGINT']) {
    process.on(signal, onSignal);
  }

  app.use(
    '/health',
    route(async () => {
      if (stopping) {
        return [503, { status: 'error' }];
      }

      await options.healthCheck?.();
      return { status: 'ok' };
    }),
  );

  return {
    start() {
      const port = app.get('port');
      server.listen(port, () => {
        logger.info('app listening', { port });
      });
    },
    stop() {
      return server.stop();
    },
  };
}
