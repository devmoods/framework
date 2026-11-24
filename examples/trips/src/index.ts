import { setGlobalLoggerContext, useRequestId } from '@devmoods/express-extras';

import { auth } from './api/auth.js';
import { createServer } from './api/index.js';

setGlobalLoggerContext(() => ({
  requestId: useRequestId(),
  currentUser: auth.useCurrentUser()?.id ?? null,
}));

const server = await createServer();
await server.start();
