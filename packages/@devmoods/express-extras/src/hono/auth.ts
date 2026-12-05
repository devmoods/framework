import { type MiddlewareHandler } from 'hono';

import { fromHttpHandler, toHttpResponse } from './request.js';
import { createRouter, type TypedRouter } from './router.js';

import {
  type AnyUser,
  authInternals,
  type AuthIsAllowedFn,
  type AuthMiddlewareOptions,
  type AuthInternals,
  type AuthOptions,
  createAuth as createExpressAuth,
  type CreateAuth as CreateExpressAuth,
  setAccessTokenCookie,
  tokenSchema,
} from '../auth.js';
import { prefersHtml } from '../auth/contentNegotiation.js';
import { InvalidToken } from '../auth/errors.js';
import { getLogger } from '../logger.js';
import { type TypedRouter as ExpressTypedRouter } from '../router.js';
import { jsonSchema } from '../validate.js';

const logger = getLogger('auth');

export interface CreateAuth<UserModel extends AnyUser> extends Omit<
  CreateExpressAuth<UserModel>,
  'middleware' | 'before' | 'protect' | 'createRouter'
> {
  /** Find the user from the token. With `false`, a request without one goes on. */
  middleware: (options?: AuthMiddlewareOptions<UserModel>) => MiddlewareHandler;
  /** Only for logged in users, and only those `isAllowed` accepts. */
  protect: (isAllowed?: AuthIsAllowedFn<UserModel>) => MiddlewareHandler;
  /** `/me`, `/logout`, `/token/refresh` and the routes of the providers. */
  createRouter: () => TypedRouter;
}

/**
 * Auth for Hono. The same as `createAuth()` for Express, with the same
 * providers, sessions and tokens, but with Hono middleware and router.
 */
export function createAuth<UserModel extends AnyUser>(
  options: AuthOptions<UserModel>,
): CreateAuth<UserModel> {
  const auth = createExpressAuth(options);
  const { providerContext, providers, filterUser, loginUrl } = auth[
    authInternals
  ] as AuthInternals<UserModel>;

  const createAuthRouter = () => {
    const router = createRouter();

    router.get('/me', {}, fromHttpHandler(auth.middleware()), () =>
      filterUser(auth.useCurrentUser()!),
    );

    router.post('/logout', { successStatus: 204 }, async (req, c) => {
      const res = toHttpResponse(c);
      await auth.logout(req, res);
      if (prefersHtml(req)) {
        return c.redirect(loginUrl);
      }
      return 204;
    });

    router.get(
      '/reset/:token',
      {
        params: jsonSchema({
          type: 'object',
          properties: { token: tokenSchema },
          required: ['token'],
        }),
      },
      async () => 200,
    );

    router.post(
      '/token/refresh',
      {},
      fromHttpHandler(auth.middleware(false)),
      async (req, c) => {
        const res = toHttpResponse(c);
        const user = auth.useCurrentUser();
        if (!user) {
          setAccessTokenCookie(res, null);
          return { token: null, user: null };
        }
        let token: string;
        try {
          ({ token } = await providerContext.login(req, res, user, true));
        } catch (error) {
          // The session ended after the middleware accepted the token
          if (error instanceof InvalidToken) {
            setAccessTokenCookie(res, null);
            return { token: null, user: null };
          }
          throw error;
        }
        logger.info('refreshed token');
        return { token, user: filterUser(user) };
      },
    );

    for (const provider of providers) {
      provider.setupRoutes(toProviderRouter(router), providerContext);
    }

    return router;
  };

  return {
    ...auth,
    middleware: (middlewareOptions) =>
      fromHttpHandler(auth.middleware(middlewareOptions)),
    protect: (isAllowed) => fromHttpHandler(auth.protect(isAllowed)),
    createRouter: createAuthRouter,
  };
}

type ProviderHandler = (
  req: unknown,
  res: ReturnType<typeof toHttpResponse>,
  next: () => void,
) => unknown;

/**
 * The providers add their routes with `(req, res)` handlers, as on Express.
 * They only use the body, query, cookies and redirects, so a Hono router
 * can take them like this.
 */
function toProviderRouter(router: TypedRouter): ExpressTypedRouter {
  const add =
    (method: 'get' | 'post' | 'put' | 'patch' | 'delete') =>
    (path: string, validation: object, ...handlers: unknown[]) => {
      const handler = handlers.at(-1) as ProviderHandler;
      const middleware = handlers
        .slice(0, -1)
        .map((m) => fromHttpHandler(m as never));
      (router[method] as (...args: unknown[]) => unknown)(
        path,
        validation,
        ...middleware,
        async (req: unknown, c: Parameters<typeof toHttpResponse>[0]) => {
          const res = toHttpResponse(c);
          const result = await handler(req, res, () => {
            throw new Error('next() is not supported in auth providers');
          });
          return res.redirectTo ? c.redirect(res.redirectTo) : result;
        },
      );
      return wrapper;
    };
  const wrapper = {
    get: add('get'),
    post: add('post'),
    put: add('put'),
    patch: add('patch'),
    delete: add('delete'),
  };
  return wrapper as unknown as ExpressTypedRouter;
}
