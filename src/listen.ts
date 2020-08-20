import { createTerminus } from '@godaddy/terminus';
import http from 'http';
import { createLogger } from './logger';

const READINESS_PERIOD_MS =
  parseInt(process.env.READINESS_PERIOD_MS || '0') || 0;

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
  }
) {
  createTerminus(server, {
    signals: ['SIGTERM', 'SIGINT'],
    async onShutdown() {
      options.logger.info('cleanup finished. shutting down.');
    },
    beforeShutdown() {
      return new Promise((resolve) => {
        setTimeout(resolve, READINESS_PERIOD_MS + 1000);
      });
    },
    async onSignal() {
      options.logger.info(`received termination signal. starting cleanup.`);
      await options?.onShutdown?.();
    },
    healthChecks: {
      '/health': async () => {},
    },
  });

  const port = options.port;
  server.listen(port, () => {
    options.logger.info('app listening', { port });
  });
}
