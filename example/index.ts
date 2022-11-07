import { listen } from '../src/index.js';
import { app, healthCheck, logger, onShutdown, redis, server } from './app.js';

async function main() {
  await redis.connect();

  listen(server, {
    port: app.get('port'),
    logger,
    onShutdown,
    healthCheck,
  });
}

main();
