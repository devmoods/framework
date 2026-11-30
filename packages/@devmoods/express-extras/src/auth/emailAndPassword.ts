import { startTimer } from '@devmoods/observability';
import argon2 from 'argon2';
import bcrypt from 'bcrypt';

import { createTokenResponse, tokenSchema } from './token.js';
import { type AnyUser, type AuthProvider } from './types.js';

import { Unauthorized } from '../errors.js';
import { getLogger } from '../logger.js';
import { jsonSchema, type ValidationSchema } from '../validate.js';

const passwordSchema: ValidationSchema = { type: 'string', minLength: 8 };
const emailSchema: ValidationSchema = { type: 'string', minLength: 4 };

const logger = getLogger('auth');

export interface AuthPasswordChangedMetadata {
  ip: string;
  userAgent: string;
}

export interface EmailAndPasswordOptions<UserModel = AnyUser> {
  login: (
    email: string,
    verifyPassword: (realPassword: string) => Promise<string>,
  ) => Promise<UserModel>;
  onPasswordResetRequest?(
    user: UserModel,
    temporaryToken: string,
  ): void | Promise<void>;
  /**
   * Called on `POST /change-password` to save the new password. After it,
   * all sessions of the user are ended (also when it throws, since it may
   * have saved the password first), so a stolen session does not survive a
   * password reset.
   */
  onPasswordChanged?(
    user: UserModel,
    newPassword: string,
    metadata: AuthPasswordChangedMetadata,
  ): Promise<void>;
  /**
   * Set to `false` to keep the sessions of the user alive after a password
   * change. Default `true`.
   */
  endSessionsOnPasswordChange?: boolean;
  onEmailVerificationRequest?(
    user: UserModel,
    temporaryToken: string,
  ): Promise<void>;
  onEmailVerified?(user: UserModel): Promise<void>;
}

export function EmailAndPasswordAuthProvider<UserModel extends AnyUser>(
  options: EmailAndPasswordOptions<UserModel>,
): AuthProvider<UserModel> {
  const skipPasswordCheck = async () => '';

  return {
    setupRoutes(router, context) {
      router.post(
        '/login',
        {
          request: jsonSchema<{
            email: string;
            password: string;
          }>({
            type: 'object',
            properties: {
              email: emailSchema,
              password: passwordSchema,
            },
            required: ['email', 'password'],
          }),
        },
        async (req, res) => {
          const { email, password } = req.body;
          const timer = startTimer();
          try {
            const user = await options.login(email, (realPassword) =>
              checkIfPasswordsMatch(realPassword, password),
            );

            const accessToken = await context.login(req, res, user);
            await context.jitter(timer.getDuration());
            logger.info('access token created');
            return createTokenResponse(accessToken);
          } catch (error: any) {
            logger.error(error);
            await context.jitter(timer.getDuration());
            throw Unauthorized('Invalid email or password', { cause: error });
          }
        },
      );

      router.post(
        '/change-password',
        {
          request: jsonSchema<{
            token: string;
            password: string;
          }>({
            type: 'object',
            properties: { token: tokenSchema, password: passwordSchema },
            required: ['token', 'password'],
          }),
        },
        async (req) => {
          const { password, token } = req.body;

          let user;
          try {
            // Verify signature and stored record before looking up the user,
            // so unverified token data never reaches getUserById.
            const uid = await context.verifyTemporaryToken(token, null, {
              purpose: 'password-reset',
              consume: false,
            });
            if (uid === 'anonymous') {
              throw new Error('Anonymous token');
            }
            user = await context.getUserById(uid);
            await context.verifyTemporaryToken(token, user, {
              purpose: 'password-reset',
            });
          } catch (error: any) {
            throw Unauthorized('Invalid token', { cause: error });
          }

          context.setCurrentUser(user);

          try {
            await options.onPasswordChanged?.(
              user,
              await hashPassword(password),
              {
                /* v8 ignore start -- @preserve */
                ip: req.ip ?? '',
                userAgent: req.headers['user-agent'] ?? '',
                /* v8 ignore end -- @preserve */
              },
            );
          } finally {
            // Also when the hook throws: it may have saved the password
            // before it failed, and the token is already used up.
            if (options.endSessionsOnPasswordChange !== false) {
              await context.endSessions(user.id);
            }
          }
          logger.info('user changed password');
          return 200;
        },
      );

      router.post(
        '/verify-email-request',
        {
          request: jsonSchema<{
            email: string;
          }>({
            type: 'object',
            properties: { email: emailSchema },
            required: ['email'],
          }),
        },
        async (req) => {
          const { email } = req.body;

          const timer = startTimer();

          try {
            const user = await options.login(email, skipPasswordCheck);
            const temporaryToken = await context.createTemporaryToken(user, {
              purpose: 'verify-email',
            });
            await options.onEmailVerificationRequest?.(user, temporaryToken);

            await context.jitter(timer.getDuration());
            return 202;
          } catch (error: any) {
            logger.error(error);
            await context.jitter(timer.getDuration());
            return 202;
          }
        },
      );

      router.post(
        '/verify-email',
        {
          request: jsonSchema<{
            token: string;
            email: string;
          }>({
            type: 'object',
            properties: { token: tokenSchema, email: emailSchema },
            required: ['token', 'email'],
          }),
        },
        async (req) => {
          const { token, email } = req.body;
          let user;
          try {
            // Verify signature and stored record before looking up the user,
            // so unverified token data never reaches login/database lookup.
            const uid = await context.verifyTemporaryToken(token, null, {
              purpose: 'verify-email',
              consume: false,
            });
            if (uid === 'anonymous') {
              throw new Error('Anonymous token');
            }
            user = await options.login(email, skipPasswordCheck);
            await context.verifyTemporaryToken(token, user, {
              purpose: 'verify-email',
            });
          } catch (error: any) {
            logger.warn('failed to verify token', {
              ...(user ? { user: context.filterUser(user) } : {}),
              error: error.message,
            });
            throw Unauthorized('Invalid token', { cause: error });
          }
          context.setCurrentUser(user);
          await options.onEmailVerified?.(user);
          logger.info('user verified');
          return 200;
        },
      );

      router.post(
        '/reset',
        {
          request: jsonSchema<{
            email: string;
          }>({
            type: 'object',
            properties: { email: emailSchema },
            required: ['email'],
          }),
        },
        context.middleware(false),
        async (req) => {
          const { email } = req.body;

          const timer = startTimer();

          try {
            const user = await options.login(email, skipPasswordCheck);
            const temporaryToken = await context.createTemporaryToken(user, {
              purpose: 'password-reset',
            });
            await options.onPasswordResetRequest?.(user, temporaryToken);
            logger.info('password reset request', { email });
          } catch (error: any) {
            logger.error(error, 'auth reset failed');
          } finally {
            await context.jitter(timer.getDuration());
          }

          return 202;
        },
      );
    },
  };
}

/**
 * Compare password against a stored hash.
 *
 * Supports both bcrypt and argon2id. A new argon2id hash will be returned
 * when using bcrypt to allow gradually migrating. If the returned hash
 * does not equal the currently stored hash in your db, you should update it.
 *
 * Returns a password hash.
 */
export async function checkIfPasswordsMatch(
  hashedUserPassword: string,
  attemptedPassword: string,
): Promise<string> {
  if (!hashedUserPassword) {
    throw new Error('User has no defined password');
  }

  // Migrate from bcrypt to argon2id
  if (hashedUserPassword.startsWith('$2')) {
    const validPassword = await bcrypt.compare(
      attemptedPassword,
      hashedUserPassword,
    );

    if (!validPassword) {
      throw new Error(`Passwords do not match`);
    }

    // Return the new argon2id hash
    return hashPassword(attemptedPassword);
  } else {
    const validPassword = await argon2.verify(
      hashedUserPassword,
      attemptedPassword,
    );

    if (!validPassword) {
      throw new Error(`Passwords do not match`);
    }
  }

  return hashedUserPassword;
}

/**
 * Returns a hash of a password suitable for storage.
 */
export function hashPassword(password: string, useArgon2Id: boolean = true) {
  if (useArgon2Id) {
    return argon2.hash(password);
  }

  return bcrypt.hash(password, 10);
}
