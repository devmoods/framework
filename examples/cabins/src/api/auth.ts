import {
  EmailAndPasswordAuthProvider,
  createAuth,
  PasswordlessAuthProvider,
  RedisTokenStorage,
  GoogleAuthProvider,
} from '@devmoods/express-extras';

import {
  loginEmail,
  passwordChangedEmail,
  resetPasswordEmail,
  verifyEmailEmail,
} from './emails.js';
import { sendEmailJob } from './jobs.js';
import { postgres, redis } from './setup.js';
import {
  markUserEmailAsVerified,
  getUserById,
  getUserByEmail,
  getUserAndPasswordByEmail,
  filterUser,
  type User,
  updateUser,
  setLastLoginAt,
  getOrCreateUserByGoogleId,
} from './users.js';

export const auth = createAuth({
  tokenStorage: new RedisTokenStorage(redis, 'varde:auth:'),
  getUserById,
  async onUserLoggedIn(user, metadata) {
    await setLastLoginAt(user.id, {
      ip: metadata.ip,
      userAgent: metadata.userAgent,
    });
  },
  providers: [
    GoogleAuthProvider({
      getOrCreateUserFromUserIdentifier: async (userIdentifier, profile) => {
        return getOrCreateUserByGoogleId(userIdentifier, profile);
      },
    }),
    PasswordlessAuthProvider({
      getUserByEmail,
      async onLoginRequest(user, challengeId, temporaryToken, otp) {
        await sendEmailJob.delay(
          loginEmail(user, { challengeId, temporaryToken, otp }),
        );
      },
    }),
    EmailAndPasswordAuthProvider({
      /**
       * Lookup a user in the db and verify that the passwords match
       */
      async login(email, verifyPassword) {
        return postgres.transaction(async () => {
          const [user, password] = await getUserAndPasswordByEmail(email);
          const updatedHash = await verifyPassword(password);
          if (updatedHash && password !== updatedHash) {
            await updateUser(user.id, { password: updatedHash });
          }
          return user;
        });
      },
      /**
       * Use this hook to let the users know that they can reset their password by
       * sending them an email.
       */
      async onPasswordResetRequest(user, temporaryToken) {
        await sendEmailJob.delay(resetPasswordEmail(user, temporaryToken));
      },
      /**
       * Save the new password to the db
       */
      async onPasswordChanged(user, newPassword, metadata) {
        await updateUser(user.id, { password: newPassword });
        await sendEmailJob.delay(passwordChangedEmail(user, metadata));
      },
      /**
       * Send an email to the user with a verification link
       */
      async onEmailVerificationRequest(user, verificationToken) {
        await sendEmailVerification(user, verificationToken);
      },
      /**
       * Update the verification status after the verification link has been clicked
       */
      async onEmailVerified(user) {
        await markUserEmailAsVerified(user.id);
      },
    }),
  ],
  filterUser,
});

export async function sendEmailVerification(
  user: User,
  verificationToken?: string,
) {
  const token = verificationToken ?? (await auth.createTemporaryToken(user));
  await sendEmailJob.delay(
    verifyEmailEmail(user, btoa(`${token}:${user.email}`)),
  );
}
