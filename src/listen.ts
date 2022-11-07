import http from 'http';

import { createTerminus } from '@godaddy/terminus';

import { createLogger } from './logger.js';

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
    logger: ReturnType<typeof createLogger>;
    onShutdown?: () => void | Promise<void>;
    healthCheck?: () => Promise<void>;
  }
) {
  createTerminus(server, {
    timeout: FORCE_EXIT_TIMEOUT,
    signals: ['SIGTERM', 'SIGINT'],
    async onShutdown() {
      options.logger.info('app shutting down');
    },
    beforeShutdown() {
      return new Promise((resolve) => {
        setTimeout(resolve, READINESS_PERIOD_MS + 1000);
      });
    },
    async onSignal() {
      options.logger.info('app received shutdown signal');
      await options?.onShutdown?.();
    },
    async onSendFailureDuringShutdown() {
      options.logger.info('app sent service not available message to client');
    },
    healthChecks: {
      '/health': async ({ state }) => {
        if (state.isShuttingDown) {
          return false;
        }

        try {
          await options?.healthCheck?.();
        } catch (error: any) {
          options.logger.error(error, 'health check failed');
          throw error;
        }
      },
    },
  });

  const port = options.port;
  server.listen(port, () => {
    options.logger.info('app listening', { port });
  });
}
