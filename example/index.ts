import 'dotenv/config';

import { listen, setGlobalLoggerContext } from '../src/index.js';
import { app, healthCheck, onShutdown, redis, server } from './app.js';

setGlobalLoggerContext(() => ({
  app: 'example',
}));

async function main() {
  await redis.connect();

  listen(server, {
    port: app.get('port'),
    onShutdown,
    healthCheck,
  });
}

main();
