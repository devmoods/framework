import 'dotenv/config';
import './instrument.js';

import { auth, createServer } from './app.js';
import { redis } from './setup.js';
import { setGlobalLoggerContext } from '../src/index.js';

setGlobalLoggerContext(() => {
  const user = auth.useCurrentUser();
  return {
    app: 'example',
    currentUser: user == null ? null : `${user.id}-${user.email}`,
  };
});

const server = createServer();
await redis.connect();
await server.start();
