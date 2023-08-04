import 'dotenv/config';

import { listen, setGlobalLoggerContext } from '../src/index.js';
import { app, auth, healthCheck, onShutdown, server } from './app.js';
import { redis } from './setup.js';

setGlobalLoggerContext(function getContext() {
  const user = auth.useCurrentUser();
  return {
    app: 'example',
    currentUser: user == null ? null : `${user.id}-${user.email}`,
  };
});

async function main() {
  await redis.connect();

  listen(server, {
    port: app.get('port'),
    onShutdown,
    healthCheck,
  });
}

main();
