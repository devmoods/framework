import { config } from '@devmoods/config';
import {
  BadRequest,
  ChangeEmailAuthProvider,
  createAuth,
  PasswordlessAuthProvider,
  RedisTokenStorage,
} from '@devmoods/express-extras';

import { sendEmailJob } from './jobs.js';
import { redis } from './setup.js';
import {
  getOrCreateUserByEmail,
  getUserByEmail,
  getUserById,
  parseEmail,
  setLastLoginAt,
  updateUserEmail,
  type User,
} from './users.js';

function parseNewEmail(input: string) {
  const email = parseEmail(input);
  if (!email) {
    throw BadRequest('This is not an email address');
  }
  return email;
}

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
    ChangeEmailAuthProvider<User>({
      async onEmailChangeRequest(
        user,
        { newEmail, currentEmailOtp, newEmailOtp },
      ) {
        const email = parseNewEmail(newEmail);
        const owner = await getUserByEmail(email);

        // Also when the new address is taken. Else the user can see here that
        // it has an account.
        await sendEmailJob.delay({
          to: user.email,
          subject: `${currentEmailOtp} is your code to change email in Sekk`,
          message: `
Somebody who is logged in as you wants to change your email to ${email}.

Enter this code to do it: ${currentEmailOtp}

The code is valid for ${config.AUTH_OTP_EXPIRES / 60} minutes. If it was not you, do not give the code to anybody.
Your email is not changed without it.
`,
        });

        if (owner && owner.id !== user.id) {
          await sendEmailJob.delay({
            to: email,
            subject: 'You already have an account in Sekk',
            message: `
Somebody wants to use this address for another account in Sekk, but it has an
account already. Nothing is changed. If it was you, log in with this address:
${config.PUBLIC_URL}/login
`,
          });
          return;
        }

        await sendEmailJob.delay({
          to: email,
          subject: `${newEmailOtp} is your code for your new email in Sekk`,
          message: `
Enter this code to use this address in Sekk: ${newEmailOtp}

The code is valid for ${config.AUTH_OTP_EXPIRES / 60} minutes. If you did not ask for this, you can ignore it.
`,
        });
      },
      onEmailChanged: (user, newEmail) =>
        updateUserEmail(user.id, parseNewEmail(newEmail)),
    }),
  ],
});
