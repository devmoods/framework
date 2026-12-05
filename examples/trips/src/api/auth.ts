import { config } from '@devmoods/config';
import {
  PasswordlessAuthProvider,
  RedisTokenStorage,
} from '@devmoods/express-extras';
import { createAuth } from '@devmoods/express-extras/hono';

import { sendEmailJob } from './jobs.js';
import { redis } from './setup.js';
import {
  getOrCreateUserByEmail,
  getUserById,
  setLastLoginAt,
  type User,
} from './users.js';

export const auth = createAuth<User>({
  tokenStorage: new RedisTokenStorage(redis, 'sekk:auth:'),
  getUserById,
  filterUser: (user) => user,
  onUserLoggedIn: (user) => setLastLoginAt(user.id),
  providers: [
    PasswordlessAuthProvider<User>({
      getUserByEmail: getOrCreateUserByEmail,
      async onLoginRequest(user, challengeId, temporaryToken, otp) {
        await sendEmailJob.delay({
          to: user.email,
          subject: `${otp} is your code for Sekk`,
          message: `
Enter this code to log in: ${otp}

Or follow this link:
${config.PUBLIC_URL}/login/${temporaryToken}

The code is valid for ${config.AUTH_OTP_EXPIRES / 60} minutes and the link for ${config.AUTH_TEMP_TOKEN_EXPIRES / 3600} hour. If you did not ask for
this, you can ignore it.
`,
        });
      },
    }),
  ],
});
