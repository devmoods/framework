import bcrypt from 'bcrypt';

import { tokenSchema } from './token.js';
import { type AnyUser, type AuthProvider } from './types.js';
import { BadRequest, Unauthorized } from '../errors.js';
import { getLogger } from '../logger.js';
import { route } from '../middleware.js';
import { validateBody, type ValidationSchema } from '../validate.js';

const passwordSchema: ValidationSchema = { type: 'string', minLength: 8 };
const emailSchema: ValidationSchema = { type: 'string', minLength: 4 };

const logger = getLogger('auth');

export interface EmailAndPasswordOptions<UserModel = AnyUser> {
  login: (
    email: string,
    verifyPassword: (realPassword: string) => Promise<boolean>,
  ) => Promise<UserModel>;
  onPasswordResetRequest?(
    user: UserModel,
    temporaryToken: string,
  ): void | Promise<void>;
  onPasswordChanged?(user: UserModel, newPassword: string): Promise<void>;
  onEmailVerificationRequest?(
    user: UserModel,
    temporaryToken: string,
  ): Promise<void>;
  onEmailVerified?(user: UserModel): Promise<void>;
}

export function EmailAndPasswordAuthProvider<UserModel extends AnyUser>(
  options: EmailAndPasswordOptions<UserModel>,
): AuthProvider<UserModel> {
  const skipPasswordCheck = async () => true;

  return {
    setupRoutes(router, context) {
      router.post(
        '/login',
        validateBody({
          type: 'object',
          properties: {
            email: { type: 'string' },
            password: { type: 'string' },
          },
          required: ['email', 'password'],
        }),
        route(async ({ body: { email, password } }, res) => {
          try {
            const user = await options.login(email, (realPassword) =>
              checkIfPasswordsMatch(realPassword, password),
            );
            const { token } = await context.login(res, user);
            logger.info('access token created');
            return [201, { token }];
          } catch (error: any) {
            logger.error(error);
            throw Unauthorized(error.message);
          }
        }),
      );

      router.post(
        '/change-password',
        validateBody({
          type: 'object',
          properties: { token: tokenSchema, password: passwordSchema },
          required: ['token', 'password'],
        }),
        route<{ password: string; token: string }>(async (req) => {
          const { password, token } = req.body;
          const email = await context.redis.get(token);

          if (!email) {
            logger.info('invalid reset token', { token });
            throw BadRequest('invalid reset token');
          }

          const user = await options.login(email, skipPasswordCheck);
          context.setCurrentUser(user);

          await options.onPasswordChanged?.(user, await hashPassword(password));
          await context.redis.del(token);
          logger.info('user changed password');
          return 200;
        }),
      );

      router.post(
        '/verify-email-request',
        validateBody({
          type: 'object',
          properties: { email: emailSchema },
          required: ['email'],
        }),
        route<{ email: string }>(async (req) => {
          const { email } = req.body;

          const user = await options.login(email, skipPasswordCheck);
          const temporaryToken = await context.createTemporaryToken(user);
          await options.onEmailVerificationRequest?.(user, temporaryToken);
          return 202;
        }),
      );

      router.post(
        '/verify-email',
        validateBody({
          type: 'object',
          properties: { token: tokenSchema, email: emailSchema },
          required: ['token', 'email'],
        }),
        route<{ token: string; email: string }>(async (req) => {
          const { token, email } = req.body;
          const storedEmail = await context.redis.get(token);

          if (!storedEmail) {
            logger.info('invalid verification token', { token });
            throw BadRequest('invalid verification token');
          }

          if (storedEmail !== email) {
            logger.info('email verification mismatch', {
              expected: storedEmail,
              actual: email,
            });
            throw BadRequest('invalid verification token');
          }

          const user = await options.login(storedEmail, skipPasswordCheck);
          context.setCurrentUser(user);

          await options.onEmailVerified?.(user);
          await context.redis.del(token);
          logger.info('user verified');
          return 200;
        }),
      );

      router.post(
        '/reset',
        context.middleware(false),
        validateBody({
          type: 'object',
          properties: { email: emailSchema },
          required: ['email'],
        }),
        route<{ email: string }>(async (req) => {
          const { email } = req.body;

          try {
            const user = await options.login(email, skipPasswordCheck);
            const temporaryToken = await context.createTemporaryToken(user);
            await options.onPasswordResetRequest?.(user, temporaryToken);
            logger.info('password reset request', { email });
          } catch (error: any) {
            logger.error(error, 'auth reset failed');
          }

          return 202;
        }),
      );
    },
  };
}

/**
 * Compare two password hashes using bcrypt.
 */
export async function checkIfPasswordsMatch(
  realPassword: string,
  attemptedPassword: string,
): Promise<boolean> {
  if (!realPassword) {
    throw new Error('User has no defined password');
  }

  const validPassword = await bcrypt.compare(attemptedPassword, realPassword);

  if (!validPassword) {
    throw new Error(`Passwords do not match`);
  }

  return true;
}

/**
 * Returns a hash of a password suitable for storage.
 */
export function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}
