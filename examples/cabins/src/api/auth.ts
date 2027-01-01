import {
  EmailAndPasswordAuthProvider,
  createAuth,
  PasswordlessAuthProvider,
  RedisTokenStorage,
  GoogleAuthProvider,
  type Request,
  type Response,
  setAccessTokenCookie,
} from '@devmoods/express-extras';

import { afterSave } from './afterSave.js';
import {
  loginEmail,
  passwordChangedEmail,
  resetPasswordEmail,
  verifyEmailEmail,
} from './emails.js';
import { sendEmailJob } from './jobs.js';
import { redis } from './setup.js';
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
  loginUrl: '/auth/login',
  async onUserLoggedIn(user, metadata) {
    await setLastLoginAt(user.id, {
      ip: metadata.ip,
      userAgent: metadata.userAgent,
    });
  },
  providers: [
    GoogleAuthProvider({
      getOrCreateUserFromUserIdentifier: (userIdentifier, profile) =>
        getOrCreateUserByGoogleId(userIdentifier, profile, claimAccount),
    }),
    PasswordlessAuthProvider({
      getUserByEmail,
      async onLoginRequest(user, challengeId, temporaryToken, otp, next) {
        await sendEmailJob.delay(
          loginEmail(user, { challengeId, temporaryToken, otp, next }),
        );
      },
      onEmailProved: claimAccount,
    }),
    EmailAndPasswordAuthProvider({
      /**
       * Lookup a user in the db and verify that the passwords match. Not in a
       * transaction: the check is slow, and a transaction holds a database
       * connection that other requests wait for.
       */
      async login(email, verifyPassword) {
        const [user, password] = await getUserAndPasswordByEmail(email);
        const updatedHash = await verifyPassword(password);
        if (updatedHash && password !== updatedHash) {
          await updateUser(user.id, { password: updatedHash });
        }
        return user;
      },
      /**
       * Use this hook to let the users know that they can reset their password by
       * sending them an email.
       */
      async onPasswordResetRequest(user, temporaryToken) {
        await sendEmailJob.delay(resetPasswordEmail(user, temporaryToken));
      },
      /**
       * Save the new password to the db. The token for it came by email, so the
       * address is theirs. Without that, `claimAccount` would later remove the
       * password they just made. The order is for the same reason as there.
       */
      async onPasswordChanged(user, newPassword, metadata) {
        await updateUser(user.id, { password: newPassword });
        if (!user.isEmailVerified) {
          await auth.endSessions(user.id);
          await markUserEmailAsVerified(user.id);
        }
        await afterSave(() =>
          sendEmailJob.delay(passwordChangedEmail(user, metadata)),
        );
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

/**
 * Log in a user who just signed up, like `POST /auth/login` does. That one
 * would check the password we just hashed, and takes at least 0.5 s, to not
 * show which emails have an account.
 */
export async function logInNewUser(req: Request, res: Response, user: User) {
  const metadata = {
    ip: req.ip ?? '',
    userAgent: req.get('User-Agent') ?? '',
  };
  await setLastLoginAt(user.id, metadata);
  const { token } = await auth.createSession(user, metadata);
  setAccessTokenCookie(res, token);
}

/**
 * The user has proved that the address is theirs, but somebody else may have
 * made the account with it, to get in later. Their password and sessions must
 * not work any more. The user can get a new password by email.
 */
async function claimAccount(user: User): Promise<void> {
  if (user.isEmailVerified) {
    return;
  }
  // In this order, and not in a transaction. The sessions end when the old
  // password can not start new ones. The account is verified when all is done,
  // so if something fails, the next login does it again.
  await updateUser(user.id, { password: '' });
  await auth.endSessions(user.id);
  await markUserEmailAsVerified(user.id);
}

export async function sendEmailVerification(
  user: User,
  verificationToken?: string,
) {
  const token =
    verificationToken ??
    (await auth.createTemporaryToken(user, { purpose: 'verify-email' }));
  await sendEmailJob.delay(
    verifyEmailEmail(user, btoa(`${token}:${user.email}`)),
  );
}
