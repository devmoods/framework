import { createTokenResponse } from './token.js';
import { type AnyUser, type AuthProvider } from './types.js';
import { Unauthorized } from '../errors.js';
import { getLogger } from '../logger.js';
import { route } from '../middleware.js';
import { validateBody } from '../validate.js';

const logger = getLogger('auth');

export interface PasswordlessAuthProviderOptions<UserModel = AnyUser> {
  getUserByEmail(email: string): Promise<UserModel>;
  onLoginRequest(user: UserModel, temporaryToken: string): Promise<void>;
}

export function PasswordlessAuthProvider<UserModel extends AnyUser>(
  options: PasswordlessAuthProviderOptions<UserModel>,
): AuthProvider<UserModel> {
  return {
    setupRoutes(router, context) {
      router.post(
        '/passwordless/login/:token',
        route(async (req, res) => {
          const { token: temporaryToken } = req.params;

          const decoded = context.decodeTemporaryToken(temporaryToken);
          const user = await context.getUserById(decoded.payload.uid);

          try {
            await context.verifyTemporaryToken(temporaryToken, user);
          } catch {
            throw Unauthorized('Invalid token');
          }

          const accessToken = await context.login(req, res, user);
          logger.info('passwordless login');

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
          const user = await options.getUserByEmail(email);
          const token = await context.createTemporaryToken(user);
          await options.onLoginRequest(user, token);
          logger.info('passwordless login requested', { email });
          return 202;
        }),
      );
    },
  };
}
