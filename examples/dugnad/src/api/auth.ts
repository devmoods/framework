import { config } from '@devmoods/config';
import {
  createAuth,
  PasskeyAuthProvider,
  PasswordlessAuthProvider,
  makeError,
  RedisTokenStorage,
  withDeadline,
} from '@devmoods/express-extras';

import {
  getPasskey,
  getPasskeys,
  savePasskey,
  setPasskeyUsed,
} from './passkeys.js';
import { email, redis } from './setup.js';
import {
  getOrCreateUserByEmail,
  getUserById,
  setLastLoginAt,
  type User,
} from './users.js';

/**
 * The request waits for the email, so a slow mail server must not hold it
 * for the minutes nodemailer would wait.
 */
export const SEND_CODE_MS = 15_000;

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
        // minutes, so when sending fails or is slow, the user asks again.
        await withDeadline(
          () =>
            email.send({
              to: user.email,
              subject: `${otp} is your code for Dugnad`,
              message: `
Enter this code to log in: ${otp}

Or follow this link:
${config.PUBLIC_URL}/login/${temporaryToken}

The code is valid for ${config.AUTH_OTP_EXPIRES / 60} minutes and the link for ${config.AUTH_TEMP_TOKEN_EXPIRES / 3600} hour. If you did not ask for
this, you can ignore it.
`,
            }),
          SEND_CODE_MS,
        ).catch((error: unknown) => {
          throw makeError(
            503,
            'Could not send the code just now. Try again in a minute.',
            {},
            { cause: error },
          );
        });
      },
    }),
    // Faster than a code, and works when the mail server does not. The email
    // is the way back in when the device is lost.
    PasskeyAuthProvider<User>({
      rpName: 'Dugnad',
      getAccountName: (user) => user.email,
      getPasskeys,
      getPasskey,
      savePasskey,
      onPasskeyUsed: setPasskeyUsed,
    }),
  ],
});
