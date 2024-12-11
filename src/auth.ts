import * as crypto from 'node:crypto';

import bcrypt from 'bcrypt';
import {
  type Request,
  type RequestHandler,
  type Response,
  Router,
} from 'express';
import jwt from 'jsonwebtoken';
import { v4 } from 'uuid';

import { config } from './config.js';
import { setContext, useContext } from './context.js';
import { BadRequest, Forbidden, NotFound, Unauthorized } from './errors.js';
import { getLogger } from './logger.js';
import { route } from './middleware.js';
import { type RedisClient } from './redis.js';
import {
  type ValidationSchema,
  validateBody,
  validateParams,
} from './validate.js';

const logger = getLogger('auth');

const TOKEN_EXPIRES_IN = config.value.AUTH_TOKEN_EXPIRES_IN;
const TEMP_TOKEN_EXIRES_IN = config.value.AUTH_TEMP_TOKEN_EXPIRES_IN;
const AUTH_SECRET = config.value.AUTH_SECRET;

const tokenSchema: ValidationSchema = {
  type: 'string',
  minLength: 50,
  maxLength: 256,
};
const passwordSchema: ValidationSchema = { type: 'string', minLength: 8 };
const emailSchema: ValidationSchema = { type: 'string', minLength: 4 };

/**
 * Returns a signed JWT token.
 */
export function createAuthToken(payload: any, secret = AUTH_SECRET) {
  return jwt.sign(payload, secret, { expiresIn: TOKEN_EXPIRES_IN });
}

/**
 * Decode the given JWT token.
 */
export function decodeAuthToken(token: string, secret = AUTH_SECRET) {
  try {
    const decoded = jwt.verify(token.trim(), secret);
    /* c8 ignore next 3 */
    if (typeof decoded === 'string') {
      throw new Error('decoded value not an object');
    }
    return { ...decoded };
  } catch (error: any) {
    throw new InvalidToken(`Failed to decode auth token: ${error.message}`);
  }
}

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

export interface AuthProviderContext<UserModel extends AnyUser> {
  filterUser: AuthOptions<UserModel>['filterUser'];
  redis: AuthOptions<UserModel>['redis'];
  setCurrentUser: (user: UserModel) => void;
  createTemporaryToken(user: UserModel): Promise<string>;
  middleware: (options?: AuthMiddlewareOptions<UserModel>) => RequestHandler;
  login: (res: Response, user: UserModel) => Promise<{ token: string }>;
}

export type AnyUser = Record<string, any>;

export interface AuthProvider<UserModel extends AnyUser> {
  setupRoutes(router: Router, context: AuthProviderContext<UserModel>): void;
}

export interface AuthOptions<UserModel extends AnyUser> {
  getUserByToken(token: Record<string, any>): Promise<UserModel>;
  providers: AuthProvider<UserModel>[];
  redis: RedisClient;
  filterUser(user: UserModel): Partial<UserModel>;
  loginUrl?: string;
}

export interface CreateAuth<UserModel extends AnyUser> {
  createRouter: () => Router;
  useCurrentUser: () => UserModel | undefined;
  middleware: (options?: AuthMiddlewareOptions<UserModel>) => RequestHandler;
  createTemporaryToken(user: UserModel): Promise<string>;
}

export type AuthMiddlewareOptions<UserModel extends AnyUser> =
  | false
  | {
      isAuthorized?: (user: UserModel) => Promise<boolean> | boolean;
    };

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
    await redis.set(token, '1', { EX: TOKEN_EXPIRES_IN });
    setAccessTokenCookie(res, token);
    setCurrentUser(user);
    return { token };
  };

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
        const token = extractAccessTokenFromRequest(req as any);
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
        const { exp, iat, ...rest } = user as any;
        const token = createAuthToken(rest);
        await redis.set(token, '1', { EX: TOKEN_EXPIRES_IN });
        setAccessTokenCookie(res, token);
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
        EX: TEMP_TOKEN_EXIRES_IN,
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

/**
 * Extract a Bearer token from the HTTP Authorization header
 * of `req`.
 */
export function parseAuthorizationHeader(req: Request): string | null {
  if (!req.headers.authorization) {
    return null;
  }

  const [type, token] = req.headers.authorization
    .split(' ')
    .map((s) => s.trim());

  if (token && type !== 'Bearer') {
    throw new InvalidToken('Only Bearer type supported in jwt()');
  }

  // No token given, this is not necessarilly an error case
  if (!token) {
    if (type) {
      return type;
      /* c8 ignore next 3 */
    }
    return null;
  }

  return token;
}

/**
 * Extract an access token from the `Request`-object.
 *
 * Checks multiple places and uses the first match. Priority:
 *   1. Request header `Authorization: `
 *   2. Cookie named `access_token`
 *
 */
export function extractAccessTokenFromRequest(req: Request): string | null {
  const authorizationHeader = parseAuthorizationHeader(req);

  if (authorizationHeader) {
    return authorizationHeader;
  }

  if (req.cookies && 'access_token' in req.cookies) {
    return req.cookies['access_token'];
  }

  return null;
}

/**
 * Set or expire the access token cookie.
 *
 * If the provided token is `null` the cookie will be cleared.
 */
export function setAccessTokenCookie(
  res: Response,
  token: string | null,
): void {
  if (token == null) {
    res.cookie('access_token', v4(), {
      expires: new Date(1970, 0, 1),
      sameSite: 'strict',
      secure: process.env.NODE_ENV === 'production',
    });
  } else {
    res.cookie('access_token', token, {
      httpOnly: true,
      sameSite: 'strict',
      secure: process.env.NODE_ENV === 'production',
    });
  }
}

class InvalidToken extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Invalid Token';
  }
}

class PermissionDenied extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Permission Denied';
  }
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
