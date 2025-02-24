import {
  EmailAndPasswordAuthProvider,
  createAuth,
  PasswordlessAuthProvider,
  RedisTokenStorage,
  type AuthPasswordChangedMetadata,
} from '@devmoods/express-extras';

import { sendEmailJob } from './jobs.js';
import { config, postgres, redis } from './setup.js';
import {
  markUserEmailAsVerified,
  getUserById,
  getUserByEmail,
  getUserAndPasswordByEmail,
  filterUser,
  type User,
  updatePassword,
  setLastLoginAt,
} from './users.js';

export const auth = createAuth({
  tokenStorage: new RedisTokenStorage(redis, 'example:auth:'),
  async getUserById(id) {
    return postgres.withConnection((connection) => {
      return getUserById(connection, id);
    });
  },
  async onUserLoggedIn(user, metadata) {
    await postgres.withConnection(async (connection) => {
      await setLastLoginAt(connection, user.id, {
        ip: metadata.ip,
        userAgent: metadata.userAgent,
      });
    });
  },
  providers: [
    PasswordlessAuthProvider({
      getUserByEmail(value) {
        return postgres.withConnection((connection) =>
          getUserByEmail(connection, value),
        );
      },
      async onLoginRequest(user, temporaryToken, otp) {
        if (!user.email) {
          throw new Error(`User ${user.id} has no email`);
        }

        await sendEmailJob.delay({
          to: user.email,
          subject: 'Your one-time password',
          message: passwordlessLoginTemplate(user, temporaryToken, otp),
        });
      },
    }),
    EmailAndPasswordAuthProvider({
      /**
       * Lookup a user in the db and verify that the passwords match
       */
      async login(email, verifyPassword) {
        return postgres.transaction(async (tx) => {
          const [user, password] = await getUserAndPasswordByEmail(tx, email);
          const updatedHash = await verifyPassword(password);
          if (updatedHash && password !== updatedHash) {
            await updatePassword(tx, user.id, updatedHash);
          }
          return user;
        });
      },
      /**
       * Use this hook to let the users know that they can reset their password by
       * sending them an email.
       */
      async onPasswordResetRequest(user, temporaryToken) {
        await sendEmailJob.delay({
          to: user.email,
          subject: 'Reset password',
          message: resetPasswordEmailTemplate(user, temporaryToken),
        });
      },
      /**
       * Save the new password to the db
       */
      async onPasswordChanged(user, newPassword, metadata) {
        await postgres.withConnection(async (connection) => {
          return updatePassword(connection, user.id, newPassword);
        });

        await sendEmailJob.delay({
          to: user.email,
          subject: 'Password changed',
          message: passwordChangedEmailTemplate(user, metadata),
        });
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
        await postgres.withConnection(async (connection) => {
          return markUserEmailAsVerified(connection, user.id);
        });
      },
    }),
  ],
  filterUser,
});

export async function sendEmailVerification(
  user: User,
  verificationToken?: string,
) {
  if (!verificationToken) {
    verificationToken = await auth.createTemporaryToken(user);
  }

  const token = btoa(`${verificationToken}:${user.email}`);

  await sendEmailJob.delay({
    to: user.email,
    subject: 'Verify email',
    message: verifyEmailTemplate(user, token),
  });
}

function resetPasswordEmailTemplate(user: User, temporaryToken: string) {
  return `
Hi ${user.name}!
  
A password reset was requested for your account.

Follow this link to reset the password:
${config.value.PUBLIC_URL!}/auth/forgot/${temporaryToken}

The link will expire in 1 hour.

If this was not requested by you, this email
can be safely ignored.
  `;
}

export function passwordlessLoginTemplate(
  user: User,
  temporaryToken: string,
  otp: string,
) {
  return `
Hi ${user.name}!

Use this link to login:
${config.value.PUBLIC_URL}/auth/magic-link/${temporaryToken}

You can also use this OTP to login:
${otp}

The link will expire in 1 hour.
  `;
}

function verifyEmailTemplate(user: User, token: string) {
  return `
Hi ${user.name}!

You recently created an account. Finish the
registration by following this link:

${config.value.PUBLIC_URL}/verify/email?token=${token}

The link will expire in 1 hour.
  `;
}

function passwordChangedEmailTemplate(
  user: User,
  metadata: AuthPasswordChangedMetadata,
) {
  return `
Hi ${user.name}!

Your password has been changed.

IP: ${metadata.ip}
User agent: ${metadata.userAgent}
  `;
}
