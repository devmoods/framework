import 'dotenv/config';

import { auth, createServer } from './app.js';
import { setGlobalLoggerContext } from '../../dist/index.js';

setGlobalLoggerContext(() => {
  const user = auth.useCurrentUser();
  return {
    currentUser: user == null ? null : `${user.id}-${user.email}`,
  };
});

const server = await createServer();
await server.start();
