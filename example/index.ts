import 'dotenv/config';

import { setGlobalLoggerContext } from '../src/index.js';
import { auth, server } from './app.js';
import { redis } from './setup.js';

setGlobalLoggerContext(() => {
  const user = auth.useCurrentUser();
  return {
    app: 'example',
    currentUser: user == null ? null : `${user.id}-${user.email}`,
  };
});

async function main() {
  await redis.connect();
  await server.start();
}

main();
