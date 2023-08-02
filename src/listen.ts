import type * as http from 'node:http';

import { createTerminus } from '@godaddy/terminus';

import { getLogger } from './logger.js';

const logger = getLogger('core');

const READINESS_PERIOD_MS =
  parseInt(process.env.DM_READINESS_PERIOD_MS || '', 10) || 0;

const FORCE_EXIT_TIMEOUT =
  parseInt(process.env.DM_FORCE_EXIT_TIMEOUT || '', 10) || 1000;

/**
 * Listen on the given port and setup proper signal
 * handlers for terminating the process properly.
 *
 * Kubernetes friendly.
 */
export function listen(
  server: http.Server,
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
