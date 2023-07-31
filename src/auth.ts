import * as crypto from 'node:crypto';

import * as bcrypt from 'bcrypt';
import {
  type Request,
  type RequestHandler,
  type Response,
  Router,
} from 'express';
import jwt from 'jsonwebtoken';
import { v4 } from 'uuid';

import { setContext, useContext } from './context.js';
import { BadRequest, NotFound, Unauthorized } from './errors.js';
import { getLogger } from './logger.js';
import { route } from './middleware.js';
import type { RedisClient } from './redis.js';
import {
  type ValidationSchema,
  validateBody,
  validateParams,
} from './validate.js';

const logger = getLogger('auth');

const TOKEN_EXPIRES_IN = 3600 * 48;
const TEMP_TOKEN_EXIRES_IN = 3600;

export function createAuthToken(
  payload: any,
  secret = process.env.APP_JWT_SECRET!,
) {
  return jwt.sign(payload, secret, { expiresIn: TOKEN_EXPIRES_IN });
}

export interface AuthLoginMethods<User = any> {
  emailAndPassword?: (
    email: string,
    verifyPassword: (realPassword: string) => Promise<boolean>,
  ) => Promise<User>;
}

export interface AuthOptions<UserModel extends Record<string, any>> {
  getUserByToken(token: Record<string, any>): Promise<UserModel>;
  methods: AuthLoginMethods<UserModel>;
  redis: RedisClient;
  filterUser(user: UserModel): Partial<UserModel>;
  tokenExpiry?: number;
  onResetRequested?(
    user: UserModel,
    temporaryToken: string,
  ): void | Promise<void>;
  onPasswordChanged?(user: UserModel, newPassword: string): Promise<void>;
}

export interface CreateAuth<UserModel extends Record<string, any>> {
  createRouter: () => Router;
  useCurrentUser: () => UserModel | undefined;
  middleware: (authorize?: boolean) => RequestHandler;
}

export function createAuth<UserModel extends Record<string, any>>({
  getUserByToken,
  methods: { emailAndPassword },
  filterUser = (x) => x,
  redis,
  tokenExpiry = TOKEN_EXPIRES_IN,
  onResetRequested,
  onPasswordChanged,
}: AuthOptions<UserModel>): CreateAuth<UserModel> {
  const useCurrentUser = () => useContext<UserModel>('currentUser');

  const setCurrentUser = (user: UserModel) => setContext('currentUser', user);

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

    if (emailAndPassword) {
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
            const user = await emailAndPassword(email, (realPassword) =>
              checkIfPasswordsMatch(realPassword, password),
            );
            const token = createAuthToken(filterUser(user));
            await redis.set(token, '1', { EX: tokenExpiry });
            setAccessTokenCookie(res, token);
            setCurrentUser(user);
            logger.info('access token created');
            return [201, { token }];
          } catch (error: any) {
            logger.error(error);
            throw Unauthorized(error.message);
          }
        }),
      );
    }

    router.get(
      '/logout',
      route(async (req, res) => {
        const token = extractAccessTokenFromRequest(req);
        if (token) {
          await redis.del(token);
        }
        setAccessTokenCookie(res, null);
        res.redirect('/');
      }),
    );

    const skipPasswordCheck = async () => true;

    const tokenSchema: ValidationSchema = {
      type: 'object',
      properties: {
        token: { type: 'string', minLength: 50, maxLength: 64 },
      },
    };

    const emailSchema: ValidationSchema = {
      type: 'string',
      minLength: 4,
    };

    if (emailAndPassword) {
      router.post(
        '/reset/:token',
        validateParams(tokenSchema),
        validateBody({
          type: 'object',
          properties: {
            password: { type: 'string', minLength: 8 },
          },
          required: ['password'],
        }),
        route(async (req) => {
          const { password } = req.body;
          const { token } = req.params;
          const email = await redis.get(token);

          if (!email) {
            logger.info('invalid reset token', { token });
            throw BadRequest('invalid reset token');
          }

          const user = await emailAndPassword(email, skipPasswordCheck);
          setCurrentUser(user);

          await onPasswordChanged?.(user, await hashPassword(password));
          await redis.del(token);
          logger.info('user changed password');
          return 200;
        }),
      );
    }

    router.get(
      '/reset/:token',
      validateParams(tokenSchema),
      route(async (req) => {
        const token = req.params.token;
        const email = await redis.get(token);

        if (!email) {
          logger.info('invalid reset token', { token });
          throw NotFound();
        }

        return 200;
      }),
    );

    router.post(
      '/reset',
      middleware(false),
      validateBody({
        type: 'object',
        properties: {
          email: emailSchema,
        },
        required: ['email'],
      }),
      route(async (req) => {
        const email = req.body.email;

        if (!emailAndPassword) {
          throw new Error('Not applicable for login method');
        }

        try {
          const user = await emailAndPassword(email, skipPasswordCheck);
          const temporaryToken = crypto.randomBytes(32).toString('hex');
          await redis.set(temporaryToken, user.email, {
            EX: TEMP_TOKEN_EXIRES_IN,
          });
          await onResetRequested?.(user, temporaryToken);
          logger.info('password reset request', { email });
        } catch (error: any) {
          logger.error(error, 'auth reset failed');
        }

        return 202;
      }),
    );

    router.get(
      '/token/refresh',
      middleware(false),
      route(async (req, res) => {
        const user = useCurrentUser()!;
        if (!user) {
          throw Unauthorized();
        }
        const { exp, iat, ...rest } = user as any;
        const token = createAuthToken(rest);
        await redis.set(token, '1', { EX: tokenExpiry });
        setAccessTokenCookie(res, token);
        logger.info('refreshed token', { user });
        return { token };
      }),
    );

    return router;
  };

  function middleware(authorize = true): RequestHandler {
    return async (req, res, next) => {
      try {
        const token = extractAccessTokenFromRequest(req);

        if (!token) {
          if (!authorize) {
            return next();
          }
          throw new InvalidToken('token missing');
        }

        const valid = await redis.get(token);

        if (!valid) {
          if (!authorize) {
            logger.warn('request with invalid access token');
            return next();
          }
          throw new InvalidToken('token expired');
        }

        const decoded = jwt.verify(token.trim(), process.env.APP_JWT_SECRET!);
        if (typeof decoded === 'string') {
          throw new Error('Failed to decode token');
        }
        const user = await getUserByToken({ ...decoded });
        setCurrentUser(user);
        next();
      } catch (error: any) {
        logger.error(error);
        next(Unauthorized('Invalid token'));
        return;
      }
    };
  }

  return {
    createRouter,
    useCurrentUser,
    middleware,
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
    throw new Error('Only Bearer type supported in jwt()');
  }

  // No token given, this is not necessarilly an error case
  if (!token) {
    if (type) {
      return type;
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

export function setAccessTokenCookie(res: Response, token: string | null) {
  if (token == null) {
    res.cookie('access_token', v4(), {
      expires: new Date(1970, 0, 1),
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

export async function checkIfPasswordsMatch(
  realPassword: string,
  attemptedPassword: string,
) {
  if (!realPassword) {
    throw new Error('User has no defined password');
  }

  const validPassword = await bcrypt.compare(attemptedPassword, realPassword);

  if (!validPassword) {
    throw new Error(`Passwords do not match`);
  }

  return true;
}

export function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}
