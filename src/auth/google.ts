import { type } from 'arktype';
import { type Request } from 'express';
import { OAuth2Client } from 'google-auth-library';

import { BadRequest, Unauthorized } from '../errors.js';
import { getLogger } from '../logger.js';
import { createTokenResponse } from './token.js';
import { type AnyUser, type AuthProvider } from './types.js';

const logger = getLogger('auth');

interface GoogleProfile {
  email: string;
  fullName: string;
}

interface GoogleAuthProviderOptions<UserModel = AnyUser> {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  getOrCreateUserFromUserIdentifier(
    userIdentifier: string,
    profile: GoogleProfile,
  ): Promise<UserModel>;
}

export function GoogleAuthProvider<UserModel extends AnyUser>(
  options: GoogleAuthProviderOptions<UserModel>,
): AuthProvider<UserModel> {
  const client = new OAuth2Client({
    clientId: options.clientId,
    clientSecret: options.clientSecret,
    redirectUri: options.redirectUri,
  });

  const verifyAuthorizationCode = async (inputCode: string) => {
    try {
      const { tokens } = await client.getToken(inputCode);
      return { idToken: tokens.id_token };
    } catch (e: any) {
      logger.error(e);
      throw Unauthorized('Invalid authorization code');
    }
  };

  const verifyIdToken = async (token: string) => {
    const ticket = await client.verifyIdToken({
      idToken: token,
      audience: options.clientId,
    });
    const payload = ticket.getPayload();
    if (!payload) {
      throw Unauthorized('Token from Google contains invalid payload');
    }
    return payload;
  };

  const requiredScopes = ['openid', 'email', 'profile'];

  return {
    setupRoutes(router, context) {
      const googleUser = { id: 'google' } as any;

      router.get('/google/login', {}, async (req, res) => {
        const state = await context.createTemporaryToken(googleUser);
        const params = new URLSearchParams();
        params.set('client_id', options.clientId);
        params.set('redirect_uri', options.redirectUri);
        params.set('response_type', 'code');
        params.set('scope', requiredScopes.join(' '));
        params.set('access_type', 'offline');
        params.set('prompt', 'select_account'); // Similar to Strava's approval_prompt
        params.set('state', state);

        res.redirect(
          `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
        );
      });

      router.get(
        '/google/callback',
        {
          query: type({
            code: 'string?',
            error: 'string?',
            scope: 'string?',
            state: 'string?',
          }),
        },
        async (req, res) => {
          const { code, error, scope, state } = req.query;

          if (error) {
            logger.error(new Error(`Google callback error: ${error}`));
            return res.redirect('/');
          }

          if (!code || !scope || !state) {
            throw BadRequest('Missing code, scope or state');
          }

          if (!requiredScopes.every((s) => scope.includes(s))) {
            throw BadRequest(
              `Missing required scopes: ${requiredScopes.join(', ')}`,
            );
          }

          try {
            await context.verifyTemporaryToken(state, googleUser, true);
          } catch (e: any) {
            logger.error(e);
            throw Unauthorized('Invalid state');
          }

          const { idToken } = await verifyAuthorizationCode(code);
          if (!idToken) {
            throw Unauthorized('Invalid id token');
          }

          const payload = await verifyIdToken(idToken);

          logger.info('google payload', { payload });

          const user = await options.getOrCreateUserFromUserIdentifier(
            payload?.sub,
            { email: payload.email!, fullName: payload.name! },
          );

          const accessToken = await context.login(
            req as unknown as Request,
            res,
            user,
          );
          logger.info('google-login', { email: user.email });

          if (req.accepts('html')) {
            return res.redirect('/');
          }

          return createTokenResponse(accessToken);
        },
      );
    },
  };
}
