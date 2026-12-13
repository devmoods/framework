import { config } from '@devmoods/config';
import {
  createAuth,
  PasswordlessAuthProvider,
  RedisTokenStorage,
} from '@devmoods/express-extras';

import { email, redis } from './setup.js';
import {
  getOrCreateUserByEmail,
  getUserById,
  setLastLoginAt,
  type User,
} from './users.js';

export const auth = createAuth<User>({
  tokenStorage: new RedisTokenStorage(redis, 'dugnad:auth:'),
  getUserById,
  filterUser: (user) => user,
  onUserLoggedIn: (user) => setLastLoginAt(user.id),
  providers: [
    PasswordlessAuthProvider<User>({
      getUserByEmail: getOrCreateUserByEmail,
      async onLoginRequest(user, challengeId, temporaryToken, otp) {
        // Sent now, not as a job: the job table would keep the code and the
        // link in plain text, also in failed jobs. A code is only good for
        // minutes, so when sending fails, the user asks for a new one.
        await email.send({
          to: user.email,
          subject: `${otp} is your code for Dugnad`,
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
