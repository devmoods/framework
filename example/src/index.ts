import {
  addDefaultLoggerOutput,
  setGlobalLoggerContext,
  useRequestId,
} from '@devmoods/express-extras';
import { SentryLoggerAdapter } from '@devmoods/sentry';

import { auth } from './api/auth.js';
import { createServer } from './api/index.js';

addDefaultLoggerOutput(new SentryLoggerAdapter());

setGlobalLoggerContext(() => {
  const user = auth.useCurrentUser();
  return {
    requestId: useRequestId(),
    currentUser: user == null ? null : `${user.id}-${user.email}`,
  };
});

const server = await createServer();
await server.start();
