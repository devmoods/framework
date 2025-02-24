import { createTokenResponse } from './token.js';
import { type AnyUser, type AuthProvider } from './types.js';
import { getLogger } from '../logger.js';
import { route } from '../middleware.js';
import { DoesNotExistError } from '../postgres.js';
import { validateBody } from '../validate.js';

const logger = getLogger('auth');

export interface PasswordlessAuthProviderOptions<UserModel = AnyUser> {
  getUserByEmail(email: string): Promise<UserModel | null>;
  onLoginRequest(
    user: UserModel,
    temporaryToken: string,
    otp: string,
  ): Promise<void>;
}

export function PasswordlessAuthProvider<UserModel extends AnyUser>(
  options: PasswordlessAuthProviderOptions<UserModel>,
): AuthProvider<UserModel> {
  const getUserOrNull = async (email: string) => {
    try {
      return await options.getUserByEmail(email);
    } catch (error) {
      if (error instanceof DoesNotExistError) {
        return null;
      }
      throw error;
    }
  };

  return {
    setupRoutes(router, context) {
      router.post(
        '/passwordless/login',
        validateBody({
          type: 'object',
          properties: {
            type: { type: 'string', enum: ['otp', 'token'] },
            otp: { type: 'string' },
            token: { type: 'string' },
          },
          required: ['type'],
        }),
        route(async (req, res) => {
          const { token: temporaryToken, otp, type: tokenType } = req.body;

          const verify =
            tokenType === 'otp'
              ? context.verifyOtp
              : context.verifyTemporaryToken;
          const tokenValue = tokenType === 'otp' ? otp : temporaryToken;

          const uid = await verify(tokenValue, null, false);
          const user = await context.getUserById(uid);
          await verify(tokenValue, user);

          const accessToken = await context.login(req, res, user);
          logger.info('passwordless login', { tokenType, uid: user.id });

          if (req.accepts('html')) {
            return res.redirect('/');
          }

          return createTokenResponse(accessToken);
        }),
      );

      /**
       * Request a one-time password for login.
       */
      router.post(
        '/passwordless/request-token',
        validateBody({
          type: 'object',
          properties: {
            email: { type: 'string' },
          },
          required: ['email'],
        }),
        route<{ email: string }>(async (req) => {
          const { email } = req.body;
          const user = await getUserOrNull(email);

          if (!user) {
            logger.warn('passwordless: user not found', { email });
            return 202;
          }

          const token = await context.createTemporaryToken(user);
          const otp = await context.createOtp(user);
          await options.onLoginRequest(user, token, otp);
          logger.info('passwordless login requested', { email });
          return 202;
        }),
      );
    },
  };
}
