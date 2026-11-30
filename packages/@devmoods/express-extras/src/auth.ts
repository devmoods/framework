import * as crypto from 'node:crypto';

import { config } from '@devmoods/config';
import {
  type NextFunction,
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
  getJwtSecret,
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
  type CreateTemporaryTokenOptions,
  type DecodedTemporaryToken,
  type OtpChallenge,
  type VerifyTemporaryTokenOptions,
} from './auth/types.js';
import {
  requestContext,
  setRequestContext,
  useRequestContext,
} from './context.js';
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
  /**
   * The user of this request, if `protect()`, `middleware()` or
   * `getCurrentUser()` has loaded it. Else `undefined`.
   */
  useCurrentUser: () => UserModel | undefined;
  /**
   * Check the token and load the user of this request, or `undefined` when
   * not logged in or the token is bad. It runs once per request: later calls,
   * and `protect()`, get the same result.
   */
  getCurrentUser: () => Promise<UserModel | undefined>;
  /** Check the token now. `middleware(false)` lets requests without a user through. */
  middleware: (options?: AuthMiddlewareOptions<UserModel>) => RequestHandler;
  /**
   * Used by `before({ auth })`. Does no work: the token is only checked when
   * `protect()`, `middleware()` or `getCurrentUser()` asks for the user.
   */
  before: () => RequestHandler;
  protect: (fn?: AuthIsAllowedFn<UserModel>) => RequestHandler;
  /**
   * Create a short-lived token for `user`. Give it a `purpose`, or it also
   * works for everything else, like changing the password.
   */
  createTemporaryToken(
    user: UserModel | null,
    options?: CreateTemporaryTokenOptions,
  ): Promise<string>;
  verifyTemporaryToken(
    token: string,
    user: UserModel | null,
    /** A boolean is the same as `{ consume }` */
    options?: boolean | VerifyTemporaryTokenOptions,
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
  /**
   * End all sessions of the user, also the ones started before this was
   * called for the first time. Use it when the credentials change (the
   * email and password provider does it on a password change) or for
   * "log out everywhere". Temporary tokens and OTP challenges are kept.
   */
  endSessions(userId: UserModel['id']): Promise<void>;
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

/**
 * Storage key of the session epoch of a user. It can not collide with a
 * session id (UUID or hex), a temporary token (base64url) or an `otp:` key.
 */
const getSessionEpochKey = (userId: unknown) => `session-epoch:${userId}`;

/**
 * The epoch must outlive every session started before it was set. Sessions
 * can be extended forever, so keep it "forever" too.
 */
const SESSION_EPOCH_EXPIRES = 10 * 365 * 24 * 60 * 60;

/** `useRequestContext()`, for functions that are not hooks. */
const readContext = <T>(key: string): T | undefined =>
  requestContext.getStore()?.get(key);

type AuthResult<UserModel> =
  | { user: UserModel; error?: undefined; anonymous?: undefined }
  | { user?: undefined; error: InvalidToken; anonymous: boolean };

const hashEquals = (left: string, right: string) => {
  const leftBuffer = Buffer.from(left, 'hex');
  const rightBuffer = Buffer.from(right, 'hex');

  if (leftBuffer.length !== rightBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(leftBuffer, rightBuffer);
};

const signatureEquals = (left: string, right: string) => {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');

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
  /** Where `getCurrentUser()` finds the request. One per auth. */
  const requestContextKey = `auth:${crypto.randomUUID()}`;
  /** The token is checked once per request. */
  const authResults = new WeakMap<Request, Promise<AuthResult<UserModel>>>();

  /**
   * A session belongs to the session epoch of its user at the time it was
   * started, and the tokens carry it as `se`. `endSessions` starts a new
   * epoch, which ends all sessions of the older ones (and the sessions from
   * before there was an epoch) without having to find them in the storage.
   */
  const getSessionEpoch = (userId: unknown) =>
    tokenStorage.get(getSessionEpochKey(userId));

  const endSessions = async (userId: UserModel['id']) => {
    await tokenStorage.set(
      getSessionEpochKey(userId),
      crypto.randomUUID(),
      SESSION_EPOCH_EXPIRES,
    );
  };

  const createSessionToken = (
    user: UserModel,
    sessionId: string,
    sessionEpoch: unknown,
  ) =>
    createAccessToken(
      {
        uid: user.id,
        sid: sessionId,
        ...(typeof sessionEpoch === 'string' ? { se: sessionEpoch } : {}),
      },
      sessionTokenVersion,
    );

  /**
   * Start a new session for `user` and return its token. Unlike `login`,
   * this does not set the cookie or call `onUserLoggedIn`.
   */
  const createSession = async (user: UserModel) => {
    const sessionId = crypto.randomUUID();
    // Read the epoch before the session is stored: if the sessions are ended
    // in between, this one has the old epoch and ends too.
    const accessToken = await createSessionToken(
      user,
      sessionId,
      await getSessionEpoch(user.id),
    );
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
      const previous = await decodeAccessToken(previousToken);
      const sessionId = getSessionId(previousToken, previous);
      // Keep the epoch of the session, so a rotation can never move an
      // ended session into the current epoch.
      accessToken = await createSessionToken(user, sessionId, previous.se);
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
    endSessions,
    getUserById,
    jitter,
  };

  const createAuthRouter = () => {
    const router = createRouter();

    router.get('/me', {}, middleware(), () => {
      const user = useCurrentUser()!;
      return filterUser(user);
    });

    router.post('/logout', { successStatus: 204 }, async (req, res) => {
      await logout(req as Request, res);
      if (prefersHtml(req as Request)) {
        return res.redirect(loginUrl);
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

  /**
   * Check the token of the request and load its user. Ends with a `user`, or
   * an `error`. `anonymous` errors (no token, a session that is gone or
   * ended) are fine on routes that do not need a user. The others mean a
   * bad token: it is cleared here, once.
   */
  async function authenticate(
    req: Request,
    res: Response,
  ): Promise<AuthResult<UserModel>> {
    const token = extractAccessTokenFromRequest(req);
    if (!token) {
      return { error: new InvalidToken('token missing'), anonymous: true };
    }

    // Only set once the token is verified, so a forged token can never
    // end somebody else's session.
    let verifiedSessionId: string | null = null;
    try {
      if (!(await tokenStorage.get(getUnverifiedSessionId(token)))) {
        logger.warn('request with invalid access token');
        return {
          error: new InvalidToken('session token expired'),
          anonymous: true,
        };
      }

      const decoded = await decodeAccessToken(token);
      verifiedSessionId = getSessionId(token, decoded);

      if (decoded.v !== sessionTokenVersion) {
        throw new InvalidToken('Invalid token version');
      }

      // A storage may answer `undefined` for a missing key
      const sessionEpoch = (await getSessionEpoch(decoded.uid)) ?? null;
      if ((decoded.se ?? null) !== sessionEpoch) {
        // Ended by `endSessions`. Treat it like a session that is gone.
        await tokenStorage.invalidate(verifiedSessionId);
        logger.warn('request with access token of an ended session');
        return { error: new InvalidToken('session ended'), anonymous: true };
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

      // The new token goes in a cookie, which needs the headers.
      if (shouldRefresh && !res.headersSent) {
        await login(req, res, user, true);
      }

      setCurrentUser(user);
      return { user };
    } catch (error) {
      if (!(error instanceof InvalidToken)) {
        throw error;
      }
      logger.error(error);
      // Clear the rejected token, but never let a storage failure mask
      // the original authentication error.
      clearTokenCookie(req, res);
      await tokenStorage
        .invalidate(verifiedSessionId ?? sha256(token))
        .catch((cleanupError) => {
          logger.error(cleanupError, 'could not invalidate session');
        });
      return { error, anonymous: false };
    }
  }

  function clearTokenCookie(req: Request, res: Response) {
    if (
      extractAccessTokenFromRequest(req) &&
      !parseAuthorizationHeader(req) &&
      !res.headersSent
    ) {
      setAccessTokenCookie(res, null);
    }
  }

  /**
   * The user of the request: the one set by a login in this request, or
   * the one of its token. The token is checked once per request, also when
   * `middleware()`, `protect()` and `getCurrentUser()` all ask.
   */
  function resolveUser(
    req: Request,
    res: Response,
  ): Promise<AuthResult<UserModel>> {
    const user = readContext<UserModel>('currentUser');
    if (user) {
      return Promise.resolve({ user });
    }
    let result = authResults.get(req);
    if (!result) {
      result = authenticate(req, res);
      authResults.set(req, result);
    }
    return result;
  }

  /** Let `getCurrentUser()` find the request it runs in. */
  function bindRequest(req: Request, res: Response) {
    setRequestContext(requestContextKey, { req, res });
  }

  async function getCurrentUser() {
    const bound = readContext<{ req: Request; res: Response }>(
      requestContextKey,
    );
    if (!bound) {
      return readContext<UserModel>('currentUser');
    }
    return (await resolveUser(bound.req, bound.res)).user;
  }

  function rejectRequest(
    req: Request,
    res: Response,
    next: NextFunction,
    error: InvalidToken,
  ) {
    if (prefersHtml(req)) {
      return res.redirect(loginUrl);
    }
    return next(Unauthorized('Invalid token', { cause: error }));
  }

  function before(): RequestHandler {
    return function bindAuth(req, res, next) {
      bindRequest(req, res);
      next();
    };
  }

  function middleware(
    options: AuthMiddlewareOptions<UserModel> = {},
  ): RequestHandler {
    let required = true;
    if (typeof options === 'boolean') {
      required = options;
      options = {};
    }
    return async function authenticationMiddleware(req, res, next) {
      try {
        bindRequest(req, res);
        const { error, anonymous } = await resolveUser(req, res);
        if (!error || (anonymous && !required)) {
          return next();
        }
        if (anonymous) {
          clearTokenCookie(req, res);
        }
        return rejectRequest(req, res, next, error);
      } catch (error: any) {
        logger.error(error);
        next(error);
      }
    };
  }

  function protect(isAuthorized?: AuthIsAllowedFn<UserModel>): RequestHandler {
    return async function authorizationMiddleware(req, res, next) {
      try {
        bindRequest(req, res);
        const { user, error, anonymous } = await resolveUser(req, res);

        if (error && !anonymous) {
          return rejectRequest(req, res, next, error);
        }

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
    const otp = crypto.randomInt(100_000, 1_000_000).toString();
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
  async function createTemporaryToken(
    user: UserModel | null,
    { purpose }: CreateTemporaryTokenOptions = {},
  ) {
    try {
      const uid = user === null ? 'anonymous' : String(user.id ?? '');

      if (!uid) {
        throw new Error('User ID is required to create a token');
      }

      const randomBytes = crypto.randomBytes(32).toString('hex');
      const payload = {
        v: '1',
        uid,
        r: randomBytes,
        ...(purpose === undefined ? {} : { purpose }),
      };
      const signature = crypto
        .createHmac('sha256', getJwtSecret())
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
      typeof decoded.payload.uid !== 'string' ||
      !['string', 'undefined'].includes(typeof decoded.payload.purpose)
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
    options: boolean | VerifyTemporaryTokenOptions = {},
  ) {
    const { consume = true, purpose } =
      typeof options === 'boolean' ? { consume: options } : options;
    const decoded = decodeTemporaryToken(token);

    const expectedSignature = crypto
      .createHmac('sha256', getJwtSecret())
      .update(JSON.stringify(decoded.payload))
      .digest('base64')
      .slice(0, 12);

    if (!signatureEquals(expectedSignature, decoded.signature)) {
      throw new InvalidToken('Invalid signature');
    }

    // Tokens without a purpose work for everything: the ones from before
    // there was a purpose, and the ones apps create without it.
    if (
      decoded.payload.purpose !== undefined &&
      decoded.payload.purpose !== purpose
    ) {
      throw new InvalidToken('Invalid token purpose');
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
    before,
    createRouter: () => createAuthRouter().getRouter(),
    useCurrentUser,
    getCurrentUser,
    middleware,
    createTemporaryToken,
    verifyTemporaryToken,
    decodeTemporaryToken,
    createOtp,
    verifyOtp,
    logout,
    createSession,
    endSessions,
    setSessionTokenVersion: (version: string) => {
      sessionTokenVersion = version;
    },
  };
}
