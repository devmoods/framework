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
import { Unauthorized } from './errors.js';
import { getLogger } from './logger.js';
import { route } from './middleware.js';
import type { RedisClient } from './redis.js';
import { validateBody } from './validate.js';

const TOKEN_EXPIRES_IN = 3600 * 48;

export function createAuthToken(
  payload: any,
  secret = process.env.APP_JWT_SECRET!
) {
  return jwt.sign(payload, secret, { expiresIn: TOKEN_EXPIRES_IN });
}

interface LoginMethods<User = any> {
  emailAndPassword?: (
    email: string,
    verifyPassword: (realPassword: string) => Promise<boolean>
  ) => Promise<User>;
}

interface AuthOptions<UserModel extends Record<string, any>> {
  getUserByToken: (token: Record<string, any>) => Promise<UserModel>;
  methods: LoginMethods<UserModel>;
  redis: RedisClient;
  filterUser?: (user: UserModel) => Partial<UserModel>;
  tokenExpiry?: number;
}

export function createAuth<UserModel extends Record<string, any>>({
  getUserByToken,
  methods: { emailAndPassword },
  filterUser = (x) => x,
  redis,
  tokenExpiry = TOKEN_EXPIRES_IN,
}: AuthOptions<UserModel>) {
  const useCurrentUser = () => useContext<UserModel>('currentUser');

  const createRouter = () => {
    const router = Router();

    router.get(
      '/me',
      middleware(),
      route(() => {
        const user = useCurrentUser()!;
        return filterUser(user);
      })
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
              checkIfPasswordsMatch(realPassword, password)
            );
            const token = createAuthToken(filterUser(user));
            await redis.set(token, '1', { EX: tokenExpiry });
            setAccessTokenCookie(res, token);
            return [201, { token }];
          } catch (error: any) {
            getLogger('core').error(error);
            throw Unauthorized(error.message);
          }
        })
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
      })
    );

    router.post(
      '/reset',
      middleware(false),
      route(async () => {
        return 202;
      })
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
        return { token };
      })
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
            return next();
          }
          throw new InvalidToken('token expired');
        }

        const decoded = jwt.verify(token.trim(), process.env.APP_JWT_SECRET!);
        if (typeof decoded === 'string') {
          throw new Error('Failed to decode token');
        }
        const user = await getUserByToken({ ...decoded });
        setContext('currentUser', user);
        next();
      } catch (error: any) {
        getLogger('core').error(error);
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

function extractAccessTokenFromRequest(req: Request): string | null {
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
  attemptedPassword: string
) {
  if (!realPassword) {
    throw new Error('User has no defined password');
  }

  const validPassword = await bcrypt.compare(attemptedPassword, realPassword);

  if (!validPassword) {
    throw new Error(`Passwords does not match`);
  }

  return true;
}

export function hashPassword(password: string) {
  return bcrypt.hash(password, 10);
}
