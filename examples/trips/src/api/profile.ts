import { createRouter } from '@devmoods/express-extras/hono';
import { type } from 'arktype';

import { auth } from './auth.js';
import { updateUserName, user } from './users.js';

export const router = createRouter();

router.put(
  '/',
  {
    request: type({ name: type('string.trim').to('1 <= string <= 60') }),
    response: user,
  },
  auth.protect(),
  ({ body }) => updateUserName(auth.useCurrentUser()!.id, body.name),
);
