import { setGlobalLoggerContext } from '@devmoods/express-extras';

import { auth, createServer } from './api/index.js';

setGlobalLoggerContext(() => {
  const user = auth.useCurrentUser();
  return {
    currentUser: user == null ? null : `${user.id}-${user.email}`,
  };
});

const server = await createServer();
await server.start();
