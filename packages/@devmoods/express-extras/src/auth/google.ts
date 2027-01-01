import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { config } from '@devmoods/config';

import { prefersHtml } from './contentNegotiation.js';
import {
  exchangeGoogleAuthorizationCode,
  verifyGoogleIdToken,
} from './google-client.js';
import { createLoginUrl, getSafeNext } from './next.js';
import { getTokenResponseSchema, routeSchema } from './routeSchema.js';
import { createTokenResponse } from './token.js';
import { type AnyUser, type AuthProvider } from './types.js';

import { BadRequest, Unauthorized } from '../errors.js';
import { type Response } from '../http/types.js';
import { getLogger } from '../logger.js';
import { jsonSchema } from '../validate.js';

const logger = getLogger('auth');

/**
 * Binds the login to the browser that started it. Holds a hash of `state`
 * and the PKCE `code_verifier`, so a callback URL from another browser fails.
 * Also holds the page to go to after the login, when it is not `/`.
 */
const GOOGLE_LOGIN_COOKIE = 'google_login';

const base64url = (buffer: Buffer) => buffer.toString('base64url');
const sha256 = (value: string) => createHash('sha256').update(value).digest();

const safeEqual = (left: Buffer, right: Buffer) =>
  left.length === right.length && timingSafeEqual(left, right);

/** Reads the cookie. Returns `null` if it is missing or does not match `state`. */
const readLoginCookie = (cookie: string | undefined, state: string) => {
  const [stateHash, codeVerifier, next, ...rest] = (cookie ?? '').split('.');
  if (!stateHash || !codeVerifier || rest.length > 0) {
    return null;
  }
  if (!safeEqual(Buffer.from(stateHash, 'base64url'), sha256(state))) {
    return null;
  }
  return {
    codeVerifier,
    next: getSafeNext(Buffer.from(next ?? '', 'base64url').toString()),
  };
};

/**
 * Go to `path` after Google sent the browser here. The browser does not send a
 * `SameSite=Strict` cookie on a redirect in a navigation that Google started,
 * so the user would look logged out on the first page. A page that sends the
 * browser on starts a new navigation, from this site.
 */
const redirectWithSession = (res: Response, path: string) => {
  if (config.AUTH_COOKIE_SAME_SITE !== 'strict') {
    return res.redirect(path);
  }

  // `getSafeNext` has encoded `"`, `<` and `>`
  const url = path.replaceAll('&', '&amp;');
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.send(
    `<!doctype html><title>Logging in</title><meta http-equiv="refresh" content="0;url=${url}"><a href="${url}">Continue</a>`,
  );
};

const getLoginQuerySchema = routeSchema<{ next?: string }>({
  type: 'object',
  properties: { next: { type: 'string' } },
});

interface GoogleProfile {
  email: string;
  fullName: string;
}

interface GoogleAuthProviderOptions<UserModel = AnyUser> {
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  hostedDomain?: string;
  /**
   * Find or make the user to log in. Called before the session is made.
   * Google has verified `profile.email`. If you connect an account with the
   * same email that was not verified before, do the same as in `onEmailProved`
   * of `PasswordlessAuthProvider` first.
   */
  getOrCreateUserFromUserIdentifier(
    userIdentifier: string,
    profile: GoogleProfile,
  ): Promise<UserModel>;
}

export function GoogleAuthProvider<UserModel extends AnyUser>({
  clientId = config.GOOGLE_AUTH_CLIENT_ID,
  clientSecret = config.GOOGLE_AUTH_CLIENT_SECRET,
  redirectUri = `${config.PUBLIC_URL}/api/v1/auth/google/callback`,
  hostedDomain,
  getOrCreateUserFromUserIdentifier,
}: GoogleAuthProviderOptions<UserModel>): AuthProvider<UserModel> {
  // The cookie is only sent to the callback.
  const cookiePath = new URL(redirectUri, 'http://localhost').pathname;
  const cookieOptions = (maxAge: number) =>
    ({
      path: cookiePath,
      maxAge,
      httpOnly: true,
      // Lax, so the browser sends it when Google redirects back.
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
    }) as const;

  const verifyAuthorizationCode = async (
    inputCode: string,
    codeVerifier: string,
  ) => {
    try {
      const tokens = await exchangeGoogleAuthorizationCode({
        code: inputCode,
        codeVerifier,
        clientId,
        clientSecret,
        redirectUri,
      });
      return { idToken: tokens.id_token };
    } catch (e: any) {
      logger.error(e);
      throw Unauthorized('Invalid authorization code', { cause: e });
    }
  };

  const verifyIdToken = async (token: string) => {
    try {
      return await verifyGoogleIdToken({
        token,
        clientId,
      });
    } catch (e: any) {
      logger.error(e);
      throw Unauthorized('Token from Google contains invalid payload', {
        cause: e,
      });
    }
  };

  const requiredScopes = ['openid', 'email', 'profile'] as const;
  const scopeAliases: Record<(typeof requiredScopes)[number], string[]> = {
    openid: ['openid'],
    email: ['email', 'https://www.googleapis.com/auth/userinfo.email'],
    profile: ['profile', 'https://www.googleapis.com/auth/userinfo.profile'],
  };

  return {
    setupRoutes(router, context) {
      router.get(
        '/google/login',
        { query: getLoginQuerySchema(), successStatus: 302 },
        async (req, res) => {
          const next = getSafeNext(req.query.next);
          const state = await context.createTemporaryToken(null, {
            purpose: 'google-login',
          });
          const codeVerifier = base64url(randomBytes(32));
          res.cookie(
            GOOGLE_LOGIN_COOKIE,
            [
              base64url(sha256(state)),
              codeVerifier,
              ...(next === '/' ? [] : [base64url(Buffer.from(next))]),
            ].join('.'),
            cookieOptions(config.AUTH_TEMP_TOKEN_EXPIRES * 1000),
          );

          const params = new URLSearchParams();
          params.set('client_id', clientId);
          params.set('redirect_uri', redirectUri);
          params.set('response_type', 'code');
          params.set('scope', requiredScopes.join(' '));
          params.set('prompt', 'select_account');
          params.set('state', state);
          params.set('code_challenge', base64url(sha256(codeVerifier)));
          params.set('code_challenge_method', 'S256');

          res.redirect(
            `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`,
          );
        },
      );

      router.get(
        '/google/callback',
        {
          query: jsonSchema<{
            code?: string;
            error?: string;
            scope?: string;
            state?: string;
          }>({
            type: 'object',
            properties: {
              code: { type: 'string' },
              error: { type: 'string' },
              scope: { type: 'string' },
              state: { type: 'string' },
            },
          }),
          // A browser gets a redirect, or a page that sends it on
          response: getTokenResponseSchema(),
          successStatus: 201,
        },
        async (req, res) => {
          const { code, error, scope, state } = req.query;
          const loginCookie = req.cookies?.[GOOGLE_LOGIN_COOKIE];

          // Each login works once, also when it fails.
          if (loginCookie !== undefined) {
            res.cookie(GOOGLE_LOGIN_COOKIE, '', cookieOptions(0));
          }

          if (error) {
            logger.error(new Error(`Google callback error: ${error}`));
            // Google gives the state here too
            const next = readLoginCookie(loginCookie, state ?? '')?.next;
            // `never`: the redirect is the answer, so there is no body to return
            return res.redirect(
              createLoginUrl(context.loginUrl, { next, error: 'google_login' }),
            ) as never;
          }

          if (!code || !scope || !state) {
            throw BadRequest('Missing code, scope or state');
          }

          const grantedScopes = new Set(scope.trim().split(/\s+/));
          if (
            !requiredScopes.every((s) =>
              scopeAliases[s].some((alias) => grantedScopes.has(alias)),
            )
          ) {
            throw BadRequest(
              `Missing required scopes: ${requiredScopes.join(', ')}`,
            );
          }

          const login = readLoginCookie(loginCookie, state);
          if (!login) {
            const reason =
              loginCookie === undefined
                ? `No ${GOOGLE_LOGIN_COOKIE} cookie: the login was not started in this browser, or it expired`
                : `The ${GOOGLE_LOGIN_COOKIE} cookie does not match state: another login was started after this one, or the callback URL came from another browser`;
            logger.warn(reason);
            throw Unauthorized('Invalid state', { cause: new Error(reason) });
          }

          try {
            await context.verifyTemporaryToken(state, null, {
              purpose: 'google-login',
            });
          } catch (e: any) {
            logger.error(e);
            throw Unauthorized('Invalid state', { cause: e });
          }

          const { idToken } = await verifyAuthorizationCode(
            code,
            login.codeVerifier,
          );
          if (!idToken) {
            throw Unauthorized('Invalid id token');
          }

          const payload = await verifyIdToken(idToken);

          if (typeof payload.sub !== 'string' || payload.sub.length === 0) {
            throw Unauthorized('Token from Google is missing subject');
          }

          if (
            typeof payload.email !== 'string' ||
            payload.email_verified !== true
          ) {
            throw Unauthorized('Token from Google contains unverified email');
          }

          if (
            hostedDomain &&
            (typeof payload.hd !== 'string' || payload.hd !== hostedDomain)
          ) {
            throw Unauthorized(
              'Token from Google contains invalid hosted domain',
            );
          }

          const user = await getOrCreateUserFromUserIdentifier(payload.sub, {
            email: payload.email,
            fullName: typeof payload.name === 'string' ? payload.name : '',
          });

          const accessToken = await context.login(req, res, user);
          logger.info('google-login', { email: user.email });

          if (prefersHtml(req)) {
            // `never`: the answer is sent
            return redirectWithSession(res, login.next) as never;
          }

          return createTokenResponse(accessToken);
        },
      );
    },
  };
}
