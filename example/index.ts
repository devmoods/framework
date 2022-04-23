import { listen } from '../src';
import { app, logger, onShutdown, redis, server } from './app';

async function main() {
  await redis.connect();

  listen(server, {
    port: app.get('port'),
    logger,
    onShutdown,
  });
}

main();
