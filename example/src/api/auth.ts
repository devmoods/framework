import {
  EmailAndPasswordAuthProvider,
  createAuth,
  getLogger,
  PasswordlessAuthProvider,
} from '@devmoods/express-extras';
import express from 'express';

import { config, postgres, redis } from './setup.js';
import {
  markUserEmailAsVerified,
  getUserById,
  getUserByEmail,
  getUserAndPasswordByEmail,
  filterUser,
} from './users.js';

export const app = express();

const logger = getLogger();

export const auth = createAuth({
  redis,
  async getUserByToken(token) {
    return postgres.withConnection((connection) => {
      return getUserByEmail(connection, token.email);
    });
  },
  providers: [
    PasswordlessAuthProvider({
      getUserByEmail: (value) => {
        return postgres.withConnection((connection) =>
          getUserByEmail(connection, value),
        );
      },
      async onLoginRequest(user, token) {
        logger.info('user requested login', {
          loginUrl: `${config.value.PUBLIC_URL}/auth/passwordless/login/${token}?email=${user.email}`,
        });
      },
    }),
    EmailAndPasswordAuthProvider({
      getUserById: (value) => {
        return postgres.withConnection((connection) =>
          getUserById(connection, value),
        );
      },

      async login(email, verifyPassword) {
        return postgres.withConnection(async (connection) => {
          const [user, password] = await getUserAndPasswordByEmail(
            connection,
            email,
          );
          await verifyPassword(password);
          return user;
        });
      },
      async onPasswordResetRequest(user, temporaryToken) {
        logger.info('user requested reset', {
          email: user.email,
          token: temporaryToken,
        });
      },
      async onPasswordChanged(user, newPassword) {
        logger.info('user updated password', {
          email: user.email,
          password: '*'.repeat(newPassword.length),
        });
      },
      async onEmailVerificationRequest(user, verificationToken) {
        logger.info('email verification needs resend', {
          email: user.email,
          token: verificationToken,
        });
      },
      async onEmailVerified(user) {
        await markUserEmailAsVerified(user.email);
      },
    }),
  ],
  filterUser,
});
