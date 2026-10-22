import * as crypto from 'node:crypto';

import { config } from '@devmoods/config';
import {
  type RequestHandler,
  type Response,
  type Request,
  type Router,
} from 'express';
import { decodeJwt } from 'jose';

import { prefersHtml } from './auth/contentNegotiation.js';
import { InvalidToken, PermissionDenied } from './auth/errors.js';
import {
  type AccessToken,
  createAccessToken,
  decodeAccessToken,
  extractAccessTokenFromRequest,
  parseAuthorizationHeader,
  setAccessTokenCookie,
  tokenSchema,
} from './auth/token.js';
import {
  type AnyUser,
  type AuthIsAllowedFn,
  type AuthMiddlewareOptions,
  type AuthOptions,
  type AuthProviderContext,
  type DecodedTemporaryToken,
  type OtpChallenge,
} from './auth/types.js';
import { setRequestContext, useRequestContext } from './context.js';
import { Forbidden, Unauthorized } from './errors.js';
import { getLogger } from './logger.js';
import { createRouter } from './router.js';
import { jsonSchema } from './validate.js';

const logger = getLogger('auth');

export * from './auth/types.js';
export * from './auth/emailAndPassword.js';
export * from './auth/passwordless.js';
export * from './auth/token.js';
export * from './auth/google.js';
export * from './auth/tokenStorage.js';

export interface CreateAuth<UserModel extends AnyUser> {
  createRouter: () => Router;
  useCurrentUser: () => UserModel | undefined;
  middleware: (options?: AuthMiddlewareOptions<UserModel>) => RequestHandler;
  before: () => RequestHandler;
  protect: (fn?: AuthIsAllowedFn<UserModel>) => RequestHandler;
  createTemporaryToken(user: UserModel | null): Promise<string>;
  verifyTemporaryToken(
    token: string,
    user: UserModel | null,
    consume?: boolean,
  ): Promise<string>;
  decodeTemporaryToken(token: string): DecodedTemporaryToken;
  createOtp(user: UserModel): Promise<OtpChallenge>;
  verifyOtp(
    challengeId: string,
    otp: string,
    user: UserModel | null,
    consume?: boolean,
  ): Promise<string>;
  logout: (req: Request, res: Response) => Promise<void>;
  /**
   * Start a new session for `user` and return its token. Unlike logging in
   * through a provider, this does not set the cookie or call
   * `onUserLoggedIn`.
   */
  createSession(user: UserModel): Promise<AccessToken & { sessionId: string }>;
  setSessionTokenVersion: (version: string) => void;
}

const sha256 = (value: string) =>
  crypto.createHash('sha256').update(value).digest('hex');

/**
 * Id of the session `token` belongs to, which is also its storage key.
 * Tokens issued before sessions got their own id belong to the session
 * stored under the hash of the token, and keep it when they are rotated.
 */
const getSessionId = (token: string, payload: Record<string, unknown>) =>
  typeof payload.sid === 'string' ? payload.sid : sha256(token);

/** Like `getSessionId`, but without verifying the token. */
const getUnverifiedSessionId = (token: string) => {
  try {
    return getSessionId(token, decodeJwt(token));
  } catch {
    return sha256(token);
  }
};

const hashEquals = (left: string, right: string) => {
  const leftBuffer = Buffer.from(left, 'hex');
  const rightBuffer = Buffer.from(right, 'hex');

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
};

export function createAuth<UserModel extends AnyUser>({
  getUserById,
  filterUser,
  tokenStorage,
  providers,
  loginUrl = '/',
  onUserLoggedIn,
  sessionTokenVersion: initialSessionTokenVersion = '1',
}: AuthOptions<UserModel>): CreateAuth<UserModel> {
  let sessionTokenVersion = initialSessionTokenVersion;
  const useCurrentUser = () => useRequestContext<UserModel>('currentUser');
  const setCurrentUser = (user: UserModel) =>
    setRequestContext('currentUser', user);

  const createSessionToken = (user: UserModel, sessionId: string) =>
    createAccessToken({ uid: user.id, sid: sessionId }, sessionTokenVersion);

  /**
   * Start a new session for `user` and return its token. Unlike `login`,
   * this does not set the cookie or call `onUserLoggedIn`.
   */
  const createSession = async (user: UserModel) => {
    const sessionId = crypto.randomUUID();
    const accessToken = await createSessionToken(user, sessionId);
    await tokenStorage.set(sessionId, String(user.id), accessToken.expiresIn);
    return { ...accessToken, sessionId };
  };

  const login = async (
    req: Request,
    res: Response,
    user: UserModel,
    isRefresh: boolean = false,
  ) => {
    let accessToken: AccessToken;
    if (isRefresh) {
      // Rotate the token, but keep the session
      const previousToken = extractAccessTokenFromRequest(req);
      if (!previousToken) {
        throw new InvalidToken('token missing');
      }
      const sessionId = getSessionId(
        previousToken,
        await decodeAccessToken(previousToken),
      );
      accessToken = await createSessionToken(user, sessionId);
      if (!(await tokenStorage.touch(sessionId, accessToken.expiresIn))) {
        throw new InvalidToken('session token expired');
      }
    } else {
      const { sessionId, ...token } = await createSession(user);
      accessToken = token;

      try {
        await onUserLoggedIn?.(user, {
          /* v8 ignore start -- @preserve */
          ip: req.ip ?? '',
          userAgent: req.headers['user-agent'] ?? '',
          /* v8 ignore end -- @preserve */
          sessionId,
        });
      } catch (error) {
        await tokenStorage.invalidate(sessionId);
        throw error;
      }
    }

    setAccessTokenCookie(res, accessToken.token);
    setCurrentUser(user);

    return accessToken;
  };

  const logout = async (req: Request, res: Response) => {
    const token = extractAccessTokenFromRequest(req);
    if (token) {
      const payload = await decodeAccessToken(token).catch(() => null);
      await tokenStorage.invalidate(
        payload ? getSessionId(token, payload) : sha256(token),
      );
      setAccessTokenCookie(res, null);
    }
  };

  // Make timing attacks harder
  const jitter = (duration: number = 0) => {
    /* v8 ignore next -- @preserve */
    if (process.env.NODE_ENV === 'test') {
      return Promise.resolve();
    }
    /* v8 ignore next -- @preserve */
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

    router.post('/logout', {}, async (req, res) => {
      await logout(req as Request, res);
      res.redirect(loginUrl);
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

    router.post('/token/refresh', {}, middleware(false), async (req, res) => {
      const user = useCurrentUser()!;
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
        /* v8 ignore next -- @preserve */
        throw error;
      }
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
      // Only set once the token is verified, so a forged token can never
      // end somebody else's session.
      let verifiedSessionId: string | null = null;
      try {
        const token = extractAccessTokenFromRequest(req);

        if (!token) {
          if (!authenticate) {
            return next();
          }
          throw new InvalidToken('token missing');
        }

        const value = await tokenStorage.get(getUnverifiedSessionId(token));

        if (!value) {
          if (!authenticate) {
            logger.warn('request with invalid access token');
            return next();
          }
          throw new InvalidToken('session token expired');
        }

        const decoded = await decodeAccessToken(token);
        verifiedSessionId = getSessionId(token, decoded);

        if (decoded.v !== sessionTokenVersion) {
          throw new InvalidToken('Invalid token version');
        }

        let user: UserModel;
        try {
          user = await getUserById(decoded.uid as string);
          if (!user) {
            throw new Error('getUserById returned an empty result');
          }
        } catch (error) {
          throw new InvalidToken('User not found', { cause: error });
        }

        const tokenLifetimeMs = decoded.exp! * 1000 - decoded.iat! * 1000;
        const remainingMs = decoded.exp! * 1000 - Date.now();
        const shouldRefresh = remainingMs < tokenLifetimeMs * 0.25;

        if (shouldRefresh) {
          await providerContext.login(req, res, user, true);
        }

        setCurrentUser(user);

        next();
      } catch (error: any) {
        logger.error(error);
        /* v8 ignore next -- @preserve */
        if (error instanceof InvalidToken) {
          // Clear the rejected token, but never let a storage failure mask
          // the original authentication error.
          const token = extractAccessTokenFromRequest(req);
          if (token) {
            if (!parseAuthorizationHeader(req)) {
              setAccessTokenCookie(res, null);
            }
            await tokenStorage
              .invalidate(verifiedSessionId ?? sha256(token))
              .catch((cleanupError) => {
                logger.error(cleanupError, 'could not invalidate session');
              });
          }
          if (prefersHtml(req)) {
            return res.redirect(loginUrl);
          }
          return next(Unauthorized('Invalid token', { cause: error }));
        }

        /* v8 ignore next -- @preserve */
        next(error);
      }
    };
  }

  function protect(isAuthorized?: AuthIsAllowedFn<UserModel>): RequestHandler {
    return async function authorizationMiddleware(req, res, next) {
      try {
        // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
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
          if (prefersHtml(req)) {
            return res.redirect(loginUrl);
          }
          return next(Forbidden('Permission denied', { cause: error }));
        }
        /* v8 ignore next -- @preserve */
        if (error instanceof InvalidToken) {
          if (prefersHtml(req)) {
            return res.redirect(loginUrl);
          }
          return next(
            Unauthorized(`Invalid token: ${error.message}`, { cause: error }),
          );
        }

        /* v8 ignore next -- @preserve */
        next(error);
      }
    };
  }

  async function createOtp(user: UserModel) {
    const otp = crypto.randomInt(100000, 999999).toString();
    const challengeId = crypto.randomUUID();
    const otpHash = sha256(otp);

    await tokenStorage.set(
      `otp:${challengeId}`,
      JSON.stringify({
        uid: String(user.id),
        otpHash,
        attempts: 0,
        maxAttempts: config.AUTH_OTP_MAX_ATTEMPTS,
      }),
      config.AUTH_OTP_EXPIRES,
    );

    return { challengeId, otp };
  }

  async function verifyOtp(
    challengeId: string,
    otp: string,
    user: UserModel | null,
    consume: boolean = true,
  ) {
    const key = `otp:${challengeId}`;
    const attemptedOtpHash = sha256(otp);

    // Every state change is a compare-and-swap against the value we read, so
    // concurrent verifications cannot both consume the challenge or lose an
    // attempt increment. A failed swap means another request changed the
    // challenge, so re-read and try again. This terminates because every
    // successful swap either increments attempts (bounded) or deletes it.
    while (true) {
      const storedChallenge = await tokenStorage.get(key);

      if (!storedChallenge) {
        throw new InvalidToken('Invalid OTP');
      }

      let parsedChallenge: {
        uid: string;
        otpHash: string;
        attempts: number;
        maxAttempts: number;
      };

      try {
        parsedChallenge = JSON.parse(storedChallenge);
      } catch (error) {
        await tokenStorage.invalidate(key);
        throw new InvalidToken('Invalid OTP', { cause: error });
      }

      if (user && parsedChallenge.uid !== String(user.id)) {
        throw new InvalidToken('Invalid OTP');
      }

      const matches = hashEquals(parsedChallenge.otpHash, attemptedOtpHash);

      if (!matches) {
        const attempts = parsedChallenge.attempts + 1;
        const swapped = await tokenStorage.compareAndSwap(
          key,
          storedChallenge,
          attempts >= parsedChallenge.maxAttempts
            ? null
            : JSON.stringify({ ...parsedChallenge, attempts }),
        );

        if (!swapped) {
          continue;
        }

        throw new InvalidToken('Invalid OTP');
      }

      if (
        consume &&
        !(await tokenStorage.compareAndSwap(key, storedChallenge, null))
      ) {
        continue;
      }

      return parsedChallenge.uid;
    }
  }

  /**
   * Create a short-lived token tied to a user that can be
   * used for different kinds of verification.
   */
  async function createTemporaryToken(user: UserModel | null) {
    try {
      const uid = user === null ? 'anonymous' : String(user.id ?? '');

      if (!uid) {
        throw new Error('User ID is required to create a token');
      }

      const randomBytes = crypto.randomBytes(32).toString('hex');
      const payload = { v: '1', uid, r: randomBytes };
      const signature = crypto
        .createHmac('sha256', config.AUTH_JWT_SECRET)
        .update(JSON.stringify(payload))
        .digest('base64')
        .slice(0, 12);

      const temporaryToken = Buffer.from(
        JSON.stringify({ payload, signature }),
      ).toString('base64url');

      await tokenStorage.set(
        temporaryToken,
        uid,
        config.AUTH_TEMP_TOKEN_EXPIRES,
      );

      return temporaryToken;
    } catch (error: any) {
      logger.error(error, 'could not create verification token');
      throw error;
    }
  }

  function decodeTemporaryToken(token: string): DecodedTemporaryToken {
    let decoded: any;
    try {
      decoded = JSON.parse(Buffer.from(token, 'base64url').toString('utf-8'));
    } catch (error) {
      throw new InvalidToken(
        `Invalid token not created by createTemporaryToken`,
        { cause: error },
      );
    }

    if (
      typeof decoded !== 'object' ||
      decoded === null ||
      typeof decoded.signature !== 'string' ||
      typeof decoded.payload !== 'object' ||
      decoded.payload === null ||
      typeof decoded.payload.uid !== 'string'
    ) {
      throw new InvalidToken(
        `Invalid token not created by createTemporaryToken`,
      );
    }

    return decoded;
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

    if (expectedSignature !== decoded.signature) {
      throw new InvalidToken('Invalid signature');
    }

    if (user !== null && decoded.payload.uid !== String(user.id)) {
      throw new InvalidToken(`Invalid user ${user.id}`);
    }

    const storedUid = await tokenStorage.get(token);

    if (!storedUid) {
      throw new InvalidToken('Invalid token not found');
    }

    if (user !== null && storedUid !== String(user.id)) {
      throw new InvalidToken(`Invalid user ${user.id}`);
    }

    if (
      consume &&
      !(await tokenStorage.compareAndSwap(token, storedUid, null))
    ) {
      throw new InvalidToken('Invalid token not found');
    }

    return storedUid;
  }

  return {
    protect,
    /* v8 ignore start -- @preserve */
    before: () => middleware(false),
    /* v8 ignore end -- @preserve */
    createRouter: () => createAuthRouter().getRouter(),
    useCurrentUser,
    middleware,
    createTemporaryToken,
    verifyTemporaryToken,
    decodeTemporaryToken,
    createOtp,
    verifyOtp,
    logout,
    createSession,
    setSessionTokenVersion: (version: string) => {
      sessionTokenVersion = version;
    },
  };
}
