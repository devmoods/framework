import * as crypto from 'node:crypto';

import { config } from '@devmoods/config';
import {
  type RequestHandler,
  type Response,
  type Request,
  type Router,
} from 'express';

import { InvalidToken, PermissionDenied } from './auth/errors.js';
import {
  createAccessToken,
  decodeAccessToken,
  extractAccessTokenFromRequest,
  setAccessTokenCookie,
  tokenSchema,
} from './auth/token.js';
import {
  TokenStorage,
  type AnyUser,
  type AuthIsAllowedFn,
  type AuthMiddlewareOptions,
  type AuthOptions,
  type AuthProviderContext,
  type DecodedTemporaryToken,
} from './auth/types.js';
import { setRequestContext, useRequestContext } from './context.js';
import { Forbidden, NotFound, Unauthorized } from './errors.js';
import { getLogger } from './logger.js';
import { type RedisClient } from './redis.js';
import { createRouter } from './router.js';
import { jsonSchema } from './validate.js';

const logger = getLogger('auth');

export * from './auth/types.js';
export * from './auth/emailAndPassword.js';
export * from './auth/passwordless.js';
export * from './auth/token.js';
export * from './auth/google.js';

export interface CreateAuth<UserModel extends AnyUser> {
  createRouter: () => Router;
  useCurrentUser: () => UserModel | undefined;
  middleware: (options?: AuthMiddlewareOptions<UserModel>) => RequestHandler;
  before: () => RequestHandler;
  allow: (fn?: AuthIsAllowedFn<UserModel>) => RequestHandler;
  protect: (fn?: AuthIsAllowedFn<UserModel>) => RequestHandler;
  isAuthorized: (fn?: (user: UserModel) => boolean) => RequestHandler;
  createTemporaryToken(user: UserModel | null): Promise<string>;
  verifyTemporaryToken(token: string, user: UserModel | null): Promise<string>;
  decodeTemporaryToken(token: string): DecodedTemporaryToken;
  createOtp(user: UserModel): Promise<string>;
  verifyOtp(otp: string, user: UserModel | null): Promise<string>;
  logout: (req: Request, res: Response) => Promise<void>;
}

export class RedisTokenStorage extends TokenStorage {
  redis: RedisClient;
  keyPrefix: string;

  constructor(
    redis: RedisClient,
    keyPrefix = `${config.REDIS_KEY_PREFIX}auth:`,
  ) {
    super();
    this.redis = redis;
    this.keyPrefix = keyPrefix;
  }

  async set(token: string, userId: string, expiresIn: number) {
    await this.redis.set(`${this.keyPrefix}${token}`, userId, {
      EX: expiresIn,
    });
  }

  async get(token: string): Promise<string | null> {
    return this.redis.get(`${this.keyPrefix}${token}`);
  }

  async invalidate(token: string): Promise<void> {
    await this.redis.del(`${this.keyPrefix}${token}`);
  }
}

const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

export function createAuth<UserModel extends AnyUser>({
  getUserById,
  filterUser,
  tokenStorage,
  providers,
  loginUrl = '/',
  onUserLoggedIn,
  sessionTokenVersion = '1',
}: AuthOptions<UserModel>): CreateAuth<UserModel> {
  const useCurrentUser = () => useRequestContext<UserModel>('currentUser');
  const setCurrentUser = (user: UserModel) =>
    setRequestContext('currentUser', user);

  const login = async (
    req: Request,
    res: Response,
    user: UserModel,
    isRefresh: boolean = false,
  ) => {
    const accessToken = createAccessToken(
      { uid: user.id },
      sessionTokenVersion,
    );
    const sessionId = sha256(accessToken.token);

    await tokenStorage.set(sessionId, String(user.id), accessToken.expiresIn);

    setAccessTokenCookie(res, accessToken.token);
    setCurrentUser(user);

    if (!isRefresh) {
      await onUserLoggedIn?.(user, {
        ip: req.ip ?? '',
        userAgent: req.headers['user-agent'] ?? '',
        sessionId,
      });
    }

    return accessToken;
  };

  const logout = async (req: Request, res: Response) => {
    const token = extractAccessTokenFromRequest(req);
    if (token) {
      await tokenStorage.invalidate(sha256(token));
      setAccessTokenCookie(res, null);
    }
  };

  // Make timing attacks harder
  const jitter = (duration: number = 0) => {
    if (process.env.NODE_ENV === 'test') {
      return Promise.resolve();
    }
    return new Promise<void>(
      (resolve) =>
        void setTimeout(resolve, Math.max((0.5 - duration) * 1000, 200)),
    );
  };

  /**
   * API for auth providers to use
   */
  const providerContext: AuthProviderContext<UserModel> = {
    filterUser,
    tokenStorage,
    setCurrentUser,
    createTemporaryToken,
    verifyTemporaryToken,
    decodeTemporaryToken,
    createOtp,
    verifyOtp,
    middleware,
    login,
    getUserById,
    jitter,
  };

  const createAuthRouter = () => {
    const router = createRouter();

    router.get('/me', {}, middleware(), () => {
      const user = useCurrentUser()!;
      return filterUser(user);
    });

    router.get('/logout', {}, async (req, res) => {
      await logout(req as Request, res);
      res.redirect(loginUrl);
    });

    /**
     * Check that a reset token is valid.
     */
    router.get(
      '/reset/:token',
      {
        params: jsonSchema({
          type: 'object',
          properties: { token: tokenSchema },
          required: ['token'],
        }),
      },
      async (req) => {
        const { token } = req.params;
        const value = await tokenStorage.get(token);

        if (!value) {
          logger.info('invalid reset token', { token });
          throw NotFound();
        }

        return 200;
      },
    );

    router.get('/token/refresh', {}, middleware(false), async (req, res) => {
      const user = useCurrentUser()!;
      if (!user) {
        setAccessTokenCookie(res, null);
        throw Unauthorized();
      }
      const { token } = await providerContext.login(
        req as Request,
        res,
        user,
        true,
      );
      logger.info('refreshed token');
      return { token, user: filterUser(user) };
    });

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
    return async function authenticationMiddleware(req, res, next) {
      try {
        const token = extractAccessTokenFromRequest(req);

        if (!token) {
          if (!authenticate) {
            return next();
          }
          throw new InvalidToken('token missing');
        }

        const sessionId = sha256(token);
        const value = await tokenStorage.get(sessionId);

        if (!value) {
          if (!authenticate) {
            logger.warn('request with invalid access token');
            return next();
          }
          await logout(req, res);
          throw new InvalidToken('session token expired');
        }

        const decoded = decodeAccessToken(token);

        if (decoded.v !== sessionTokenVersion) {
          await logout(req, res);
          throw new InvalidToken('Invalid token version');
        }

        let user: UserModel;
        try {
          user = await getUserById(decoded.uid);
        } catch {
          await logout(req, res);
          throw new InvalidToken('User not found');
        }

        const tokenLifetimeMs = decoded.exp! * 1000 - decoded.iat! * 1000;
        const remainingMs = decoded.exp! * 1000 - Date.now();
        const shouldRefresh = remainingMs < tokenLifetimeMs * 0.25;

        if (options.isAuthorized && !(await options.isAuthorized(user))) {
          throw new PermissionDenied('Permission denied');
        }

        if (shouldRefresh) {
          await providerContext.login(req, res, user, true);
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
          return next(Unauthorized(`Invalid token: ${error.message}`));
        }

        next(error);
      }
    };
  }

  function protect(
    isAuthorized: AuthIsAllowedFn<UserModel> = () => true,
  ): RequestHandler {
    return async function authorizationMiddleware(req, res, next) {
      try {
        const user = useCurrentUser();

        if (!user) {
          throw new InvalidToken('User not logged in');
        }

        if (isAuthorized && !(await isAuthorized(user))) {
          throw new PermissionDenied('Permission denied');
        }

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
          return next(Unauthorized(`Invalid token: ${error.message}`));
        }

        next(error);
      }
    };
  }

  async function createOtp(user: UserModel) {
    const otp = crypto.randomInt(100000, 999999).toString();

    await tokenStorage.set(otp, String(user.id), config.AUTH_OTP_EXPIRES);

    return otp;
  }

  async function verifyOtp(
    otp: string,
    user: UserModel | null,
    consume: boolean = true,
  ) {
    const storedUid = await tokenStorage.get(otp);

    if (!storedUid) {
      throw new InvalidToken('Invalid OTP');
    }

    /* c8 ignore next 3 */
    if (user && storedUid !== user.id) {
      throw new InvalidToken('Invalid OTP');
    }

    if (consume) {
      await tokenStorage.invalidate(otp);
    }

    return storedUid;
  }

  /**
   * Create a short-lived token tied to a user that can be
   * used for different kinds of verification.
   */
  async function createTemporaryToken(user: UserModel | null) {
    try {
      const uid = user === null ? 'anonymous' : user.id;
      const randomBytes = crypto.randomBytes(32).toString('hex');
      const payload = { v: '1', uid: uid, r: randomBytes };
      const signature = crypto
        .createHmac('sha256', config.AUTH_JWT_SECRET)
        .update(JSON.stringify(payload))
        .digest('base64')
        .slice(0, 12);

      if (!uid) {
        throw new Error('User ID is required to create a token');
      }

      const temporaryToken = Buffer.from(
        JSON.stringify({ payload, signature }),
      ).toString('base64url');

      await tokenStorage.set(
        temporaryToken,
        String(uid),
        config.AUTH_TEMP_TOKEN_EXPIRES,
      );

      return temporaryToken;
    } catch (error: any) {
      logger.error(error, 'could not create verification token');
      throw error;
    }
  }

  function decodeTemporaryToken(token: string): DecodedTemporaryToken {
    return JSON.parse(Buffer.from(token, 'base64url').toString('utf-8'));
  }

  async function verifyTemporaryToken(
    token: string,
    user: UserModel | null,
    consume: boolean = true,
  ) {
    const decoded = decodeTemporaryToken(token);

    const expectedSignature = crypto
      .createHmac('sha256', config.AUTH_JWT_SECRET)
      .update(JSON.stringify(decoded.payload))
      .digest('base64')
      .slice(0, 12);

    /* c8 ignore next 3 */
    if (expectedSignature !== decoded.signature) {
      throw new InvalidToken('Invalid signature');
    }

    if (user !== null && decoded.payload.uid !== user.id) {
      throw new InvalidToken(`Invalid user ${user.id}`);
    }

    const storedUid = await tokenStorage.get(token);

    if (!storedUid) {
      throw new InvalidToken('Invalid token not found');
    }

    if (user !== null && storedUid !== user.id) {
      throw new InvalidToken(`Invalid user ${user.id}`);
    }

    if (consume) {
      await tokenStorage.invalidate(token);
    }

    return storedUid;
  }

  return {
    allow: protect,
    protect,
    before: () => middleware(false),
    isAuthorized: (fn) => middleware({ isAuthorized: fn || (() => true) }),
    createRouter: () => createAuthRouter().getRouter(),
    useCurrentUser,
    middleware,
    createTemporaryToken,
    verifyTemporaryToken,
    decodeTemporaryToken,
    createOtp,
    verifyOtp,
    logout,
  };
}
