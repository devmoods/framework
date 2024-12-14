import * as crypto from 'node:crypto';

import { type RequestHandler, type Response, Router } from 'express';

import { InvalidToken, PermissionDenied } from './auth/errors.js';
import {
  createAuthToken,
  decodeAuthToken,
  extractAccessTokenFromRequest,
  setAccessTokenCookie,
  tokenSchema,
} from './auth/token.js';
import {
  type AnyUser,
  type AuthMiddlewareOptions,
  type AuthOptions,
} from './auth/types.js';
import { config } from './config.js';
import { setContext, useContext } from './context.js';
import { Forbidden, NotFound, Unauthorized } from './errors.js';
import { getLogger } from './logger.js';
import { route } from './middleware.js';
import { validateParams } from './validate.js';

const logger = getLogger('auth');

export * from './auth/types.js';
export * from './auth/emailAndPassword.js';
export * from './auth/token.js';

export interface CreateAuth<UserModel extends AnyUser> {
  createRouter: () => Router;
  useCurrentUser: () => UserModel | undefined;
  middleware: (options?: AuthMiddlewareOptions<UserModel>) => RequestHandler;
  createTemporaryToken(user: UserModel): Promise<string>;
}

export function createAuth<UserModel extends AnyUser>({
  getUserByToken,
  filterUser,
  redis,
  providers,
  loginUrl = '/',
}: AuthOptions<UserModel>): CreateAuth<UserModel> {
  const useCurrentUser = () => useContext<UserModel>('currentUser');
  const setCurrentUser = (user: UserModel) => setContext('currentUser', user);

  const login = async (res: Response, user: UserModel) => {
    const token = createAuthToken(filterUser(user));
    await redis.set(token, '1', { EX: config.value.AUTH_TOKEN_EXPIRES_IN });
    setAccessTokenCookie(res, token);
    setCurrentUser(user);
    return { token };
  };

  /**
   * API for auth providers to use
   */
  const providerContext = {
    filterUser,
    redis,
    setCurrentUser,
    createTemporaryToken,
    middleware,
    login,
  };

  const createRouter = () => {
    const router = Router();

    router.get(
      '/me',
      middleware(),
      route(() => {
        const user = useCurrentUser()!;
        return filterUser(user);
      }),
    );

    router.get(
      '/logout',
      route(async (req, res) => {
        const token = extractAccessTokenFromRequest(req);
        if (token) {
          await redis.del(token);
        }
        setAccessTokenCookie(res, null);
        res.redirect(loginUrl);
      }),
    );
    /**
     * Check that a reset token is valid.
     */
    router.get(
      '/reset/:token',
      validateParams({
        type: 'object',
        properties: { token: tokenSchema },
        required: ['token'],
      }),
      route(async (req) => {
        const { token } = req.params;
        const email = await redis.get(token);

        if (!email) {
          logger.info('invalid reset token', { token });
          throw NotFound();
        }

        return 200;
      }),
    );

    router.get(
      '/token/refresh',
      middleware(false),
      route(async (req, res) => {
        const user = useCurrentUser()!;
        if (!user) {
          setAccessTokenCookie(res, null);
          throw Unauthorized();
        }
        const { token } = await providerContext.login(res, user);
        logger.info('refreshed token');
        return { token, user: filterUser(user) };
      }),
    );

    for (const provider of providers) {
      provider.setupRoutes(router, providerContext);
    }

    return router;
  };

  function middleware(
    options: AuthMiddlewareOptions<UserModel> = {},
  ): RequestHandler {
    let authenticate = true;
    if (typeof options === 'boolean') {
      authenticate = options;
      options = {};
    }
    return async (req, res, next) => {
      try {
        const token = extractAccessTokenFromRequest(req);

        if (!token) {
          if (!authenticate) {
            return next();
          }
          throw new InvalidToken('token missing');
        }

        const valid = await redis.get(token);

        if (!valid) {
          if (!authenticate) {
            logger.warn('request with invalid access token');
            return next();
          }
          throw new InvalidToken('token expired');
        }

        const decoded = decodeAuthToken(token);

        let user: UserModel;
        try {
          user = await getUserByToken(decoded);
        } catch {
          throw new InvalidToken('User not found');
        }

        if (options.isAuthorized && !(await options.isAuthorized(user))) {
          throw new PermissionDenied('Permission denied');
        }

        setCurrentUser(user);

        next();
      } catch (error: any) {
        logger.error(error);

        if (error instanceof PermissionDenied) {
          if (req.accepts('html')) {
            return res.redirect(loginUrl);
          }
          return next(Forbidden('Permission denied'));
        }

        if (error instanceof InvalidToken) {
          if (req.accepts('html')) {
            return res.redirect(loginUrl);
          }
          return next(Unauthorized('Invalid token'));
        }

        next(error);
      }
    };
  }

  /**
   * Create a short-lived token tied to a user that can be
   * used for different kinds of verification.
   */
  async function createTemporaryToken(user: UserModel) {
    try {
      const temporaryToken = crypto.randomBytes(32).toString('hex');
      await redis.set(temporaryToken, user.email, {
        EX: config.value.AUTH_TEMP_TOKEN_EXPIRES_IN,
      });
      return temporaryToken;
    } catch (error: any) {
      logger.error(error, 'could not create verification token');
      throw error;
    }
  }

  return {
    createRouter,
    useCurrentUser,
    middleware,
    createTemporaryToken,
  };
}
