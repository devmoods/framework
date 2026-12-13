import { setGlobalLoggerContext, useRequestId } from '@devmoods/express-extras';

import { auth } from './api/auth.js';
import { app } from './api/index.js';

setGlobalLoggerContext(() => ({
  requestId: useRequestId(),
  currentUser: auth.useCurrentUser()?.id ?? null,
}));

await app.start();
