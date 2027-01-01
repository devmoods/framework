import * as crypto from 'node:crypto';

import { config } from '@devmoods/config';
import { DoesNotExistError } from '@devmoods/postgres';
import { decodeJwt } from 'jose';

import { prefersHtml } from './auth/contentNegotiation.js';
import { InvalidToken, PermissionDenied } from './auth/errors.js';
import { createLoginUrl, getNextFromPage } from './auth/next.js';
import { routeSchema } from './auth/routeSchema.js';
import {
  createNextSessionEpoch,
  createSessionIndex,
  isInSessionEpoch,
  updateStored,
} from './auth/sessions.js';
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
  type AuthSession,
  type AuthSessionMetadata,
  type CreateTemporaryTokenOptions,
  type DecodedTemporaryToken,
  type EndSessionsOptions,
  type OtpChallenge,
  type VerifyTemporaryTokenOptions,
} from './auth/types.js';
import {
  CURRENT_USER_CONTEXT_KEY,
  isSubrequest,
  SESSION_ID_CONTEXT_KEY,
  setRequestContext,
  useRequestContext,
} from './context.js';
import { Forbidden, Unauthorized } from './errors.js';
import {
  type Request,
  type RequestHandler,
  type Response,
} from './http/types.js';
import { getLogger } from './logger.js';
import { createRouter, type TypedRouter } from './router.js';
import { jsonSchema, type ValidationSchema } from './validate.js';

const logger = getLogger('auth');

/** What `filterUser` gives. Only the app knows the fields. */
const userSchema: ValidationSchema = { type: 'object' };
const getUserSchema = routeSchema<Record<string, unknown>>(userSchema);

const getRefreshSchema = routeSchema<{
  token: string | null;
  user: Record<string, unknown> | null;
}>({
  type: 'object',
  properties: {
    token: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    user: { anyOf: [userSchema, { type: 'null' }] },
  },
  required: ['token', 'user'],
});

export * from './auth/types.js';
export * from './auth/emailAndPassword.js';
export * from './auth/passkey.js';
export * from './auth/changeEmail.js';
export * from './auth/passwordless.js';
export * from './auth/token.js';
export * from './auth/google.js';
export * from './auth/tokenStorage.js';
export { getSafeNext } from './auth/next.js';

export interface CreateAuth<UserModel extends AnyUser> {
  createRouter: () => TypedRouter;
  useCurrentUser: () => UserModel | undefined;
  /**
   * Id of the session this request is made with, or `undefined` when nobody is
   * logged in. `listSessions` has the same id. It can not be used to log in.
   */
  useSessionId: () => string | undefined;
  middleware: (options?: AuthMiddlewareOptions<UserModel>) => RequestHandler;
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
   * `onUserLoggedIn`. Give it the `ip` and `userAgent` to have them in
   * `listSessions`.
   */
  createSession(
    user: UserModel,
    metadata?: AuthSessionMetadata,
  ): Promise<AccessToken & { sessionId: string }>;
  /**
   * The live sessions of the user, the last started first. At most the 100
   * last started, and not the ones from before the list was added to this
   * library.
   */
  listSessions(userId: UserModel['id']): Promise<AuthSession[]>;
  /**
   * End one session of the user. Resolves to `false` when there was nothing to
   * end. It never ends the session of another user, so the id can come from
   * the client, as long as `userId` does not.
   */
  endSession(userId: UserModel['id'], sessionId: string): Promise<boolean>;
  /**
   * End all sessions of the user, also the ones started before this was
   * called for the first time. Use it when the credentials change (the
   * email and password provider does it on a password change) or for
   * "log out everywhere". Temporary tokens and OTP challenges are kept: end
   * them with `endTemporaryTokens`.
   *
   * `except` is the id of a session to keep, for "log out everywhere else". It
   * does not bring back a session that has ended.
   */
  endSessions(
    userId: UserModel['id'],
    options?: EndSessionsOptions,
  ): Promise<void>;
  /**
   * End all temporary tokens and OTP challenges of the user, like login links
   * that are sent but not used. Use it when the email of the user changes.
   * `ChangeEmailAuthProvider` does it for you. Sessions are kept.
   */
  endTemporaryTokens(userId: UserModel['id']): Promise<void>;
  setSessionTokenVersion: (version: string) => void;
  /**
   * Throw when config that auth needs, like `AUTH_JWT_SECRET`, is missing.
   * Call it in `onStart`, so a server without it fails at start, not on the
   * first login. `manage` commands do not start the server, so they still
   * work without it.
   */
  assertConfig(): void;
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

/**
 * Only for the two storage reads. Decode the same text as `decodeAccessToken()`
 * verifies, but keep the original token for the hash of an old session.
 */
const getUnverifiedIds = (token: string) => {
  try {
    const payload = decodeJwt(token.trim());
    return { userId: payload.uid, sessionId: getSessionId(token, payload) };
  } catch {
    return { userId: undefined, sessionId: sha256(token) };
  }
};

/**
 * Storage key of the session epoch of a user. It can not collide with a
 * session id (UUID or hex), a temporary token (base64url) or a key with
 * another prefix, like `otp:`.
 */
const getSessionEpochKey = (userId: unknown) => `session-epoch:${userId}`;

/** Like `getSessionEpochKey`, for temporary tokens and OTP challenges. */
const getTokenEpochKey = (userId: unknown) => `token-epoch:${userId}`;

/**
 * The epoch must outlive every session started before it was set. Sessions
 * can be extended forever, so keep it "forever" too. The token epoch is kept
 * as long: a token carries the epoch it was made in, so it would stop working
 * if the epoch expired before it.
 */
const EPOCH_EXPIRES = 10 * 365 * 24 * 60 * 60;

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
  const useCurrentUser = () =>
    useRequestContext<UserModel>(CURRENT_USER_CONTEXT_KEY);

  const setCurrentUser = (user: UserModel) =>
    setRequestContext(CURRENT_USER_CONTEXT_KEY, user);

  const useSessionId = () => useRequestContext<string>(SESSION_ID_CONTEXT_KEY);

  const setSessionId = (sessionId: string) =>
    setRequestContext(SESSION_ID_CONTEXT_KEY, sessionId);

  /** See `isInSessionEpoch` */
  const getSessionEpoch = async (userId: unknown) =>
    // A storage may answer `undefined` for a missing key
    (await tokenStorage.get(getSessionEpochKey(userId))) ?? null;

  const sessionIndex = createSessionIndex(tokenStorage, getSessionEpoch);

  /**
   * For removing sessions that have ended from the list. They have ended also
   * when that fails, and `listSessions` leaves them out, so the call is done.
   */
  const logIndexError = (error: unknown) => {
    logger.error(error, 'could not remove ended sessions from the list');
  };

  const endSessions = async (
    userId: UserModel['id'],
    { except }: EndSessionsOptions = {},
  ) => {
    const key = getSessionEpochKey(userId);

    if (except === undefined) {
      await tokenStorage.set(key, crypto.randomUUID(), EPOCH_EXPIRES);
    } else {
      // The new epoch depends on the one before it. If the sessions are ended
      // by another call in between, `except` must not come back.
      await updateStored(tokenStorage, key, EPOCH_EXPIRES, (current) =>
        createNextSessionEpoch(except, current),
      );
      await tokenStorage.touch(key, EPOCH_EXPIRES);
    }

    await sessionIndex.removeEnded(userId).catch(logIndexError);
  };

  const endSession = async (userId: UserModel['id'], sessionId: string) => {
    // The value of a session is the id of its user, so this does nothing with
    // the session of somebody else.
    const hasEnded = await tokenStorage.compareAndSwap(
      sessionId,
      String(userId),
      null,
    );
    if (hasEnded) {
      await sessionIndex.remove(userId, sessionId).catch(logIndexError);
    }
    return hasEnded;
  };

  const listSessions = (userId: UserModel['id']) =>
    sessionIndex.list(userId, sessionTokenVersion);

  /**
   * Works like the session epoch: temporary tokens and OTP challenges carry
   * the epoch they were made in as `te`, and only work in that one.
   */
  const getTokenEpoch = (userId: unknown) =>
    tokenStorage.get(getTokenEpochKey(userId));

  const endTemporaryTokens = async (userId: UserModel['id']) => {
    await tokenStorage.set(
      getTokenEpochKey(userId),
      crypto.randomUUID(),
      EPOCH_EXPIRES,
    );
  };

  const isTokenEnded = async (userId: string, tokenEpoch: unknown) =>
    // A storage may answer `undefined` for a missing key
    ((await getTokenEpoch(userId)) ?? null) !== (tokenEpoch ?? null);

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
  const createSession = async (
    user: UserModel,
    { ip, userAgent }: AuthSessionMetadata = {},
  ) => {
    const sessionId = crypto.randomUUID();
    // Read the epoch before the session is stored: if the sessions are ended
    // in between, this one has the old epoch and ends too.
    const sessionEpoch = await getSessionEpoch(user.id);
    const tokenVersion = sessionTokenVersion;
    const accessToken = await createSessionToken(user, sessionId, sessionEpoch);
    // Before the session is there, so there is never one that is not listed
    await sessionIndex.add(
      user.id,
      {
        id: sessionId,
        se: sessionEpoch ?? undefined,
        v: tokenVersion,
        ip,
        userAgent,
      },
      accessToken.expiresIn,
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
    let sessionId: string;
    if (isRefresh) {
      // Rotate the token, but keep the session
      const previousToken = extractAccessTokenFromRequest(req);
      if (!previousToken) {
        throw new InvalidToken('token missing');
      }
      const previous = await decodeAccessToken(previousToken);
      sessionId = getSessionId(previousToken, previous);
      // Keep the epoch of the session, so a rotation can never move an
      // ended session into the current epoch.
      accessToken = await createSessionToken(user, sessionId, previous.se);
      if (!(await tokenStorage.touch(sessionId, accessToken.expiresIn))) {
        throw new InvalidToken('session token expired');
      }
      await sessionIndex.refresh(user.id, sessionId, accessToken.expiresIn);
    } else {
      const metadata = {
        /* v8 ignore start -- @preserve */
        ip: req.ip ?? '',
        userAgent: req.headers['user-agent'] ?? '',
        /* v8 ignore end -- @preserve */
      };
      ({ sessionId, ...accessToken } = await createSession(user, metadata));

      try {
        await onUserLoggedIn?.(user, { ...metadata, sessionId });
      } catch (error) {
        await tokenStorage.invalidate(sessionId);
        await sessionIndex.remove(user.id, sessionId).catch(logIndexError);
        throw error;
      }
    }

    setAccessTokenCookie(res, accessToken.token);
    setCurrentUser(user);
    setSessionId(sessionId);

    return accessToken;
  };

  const logout = async (req: Request, res: Response) => {
    const token = extractAccessTokenFromRequest(req);
    if (token) {
      const payload = await decodeAccessToken(token).catch(() => null);
      const sessionId = payload ? getSessionId(token, payload) : sha256(token);
      await tokenStorage.invalidate(sessionId);
      setAccessTokenCookie(res, null);
      if (payload) {
        await sessionIndex.remove(payload.uid, sessionId).catch(logIndexError);
      }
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
   * The login page, with the page of `req` as `next`. A login can only go back
   * to a page that is read, not to a form post.
   */
  const getLoginUrl = (req: Request) =>
    req.method === 'GET' || req.method === 'HEAD'
      ? createLoginUrl(loginUrl, {
          next: getNextFromPage(req.originalUrl, loginUrl),
        })
      : loginUrl;

  /**
   * API for auth providers to use
   */
  const providerContext: AuthProviderContext<UserModel> = {
    filterUser,
    loginUrl,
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
    endTemporaryTokens,
    getUserById,
    jitter,
  };

  const createAuthRouter = () => {
    const router = createRouter();

    router.get('/me', { response: getUserSchema() }, middleware(), () => {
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

    router.post(
      '/token/refresh',
      { response: getRefreshSchema() },
      middleware(false),
      async (req, res) => {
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
      },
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
    return async function authenticationMiddleware(req, res, next) {
      // Only set once the token is verified, so a forged token can never
      // end somebody else's session.
      let verifiedSessionId: string | null = null;
      // Made in this process for a request that has a user (as an SSR
      // loader). It runs as that user, so there is no need to check again.
      // oxlint-disable-next-line eslint-plugin-react-hooks/rules-of-hooks
      if (isSubrequest(req) && useCurrentUser()) {
        return next();
      }
      try {
        const token = extractAccessTokenFromRequest(req);

        if (!token) {
          if (!authenticate) {
            return next();
          }
          throw new InvalidToken('token missing');
        }

        // Read the epoch and the session together to save a round trip.
        // Only use the epoch after verifying the token.
        const unverified = getUnverifiedIds(token);
        const sessionEpochRead =
          unverified.userId === undefined
            ? Promise.resolve(null)
            : getSessionEpoch(unverified.userId);
        // Not used when the session is gone, so do not let it go unhandled
        sessionEpochRead.catch(() => {});

        const sessionRead = tokenStorage.get(unverified.sessionId);

        // Look up the user at the same time, to save one more round trip. The
        // signature is checked first, so a forged token gives no lookup. Only
        // use the user when the session is good.
        const decodedToken = decodeAccessToken(token);
        const userRead = decodedToken.then(({ uid }) =>
          getUserById(uid as string),
        );
        // Also fails when the token does, so this covers both
        userRead.catch(() => {});

        const value = await sessionRead;

        if (!value) {
          if (!authenticate) {
            logger.warn('request with invalid access token');
            return next();
          }
          throw new InvalidToken('session token expired');
        }

        const decoded = await decodedToken;
        verifiedSessionId = getSessionId(token, decoded);

        if (decoded.v !== sessionTokenVersion) {
          throw new InvalidToken('Invalid token version');
        }

        const sessionEpoch = await sessionEpochRead;
        if (!isInSessionEpoch(verifiedSessionId, decoded.se, sessionEpoch)) {
          // Ended by `endSessions`. Treat it like a session that is gone.
          await tokenStorage.invalidate(verifiedSessionId);
          if (!authenticate) {
            logger.warn('request with access token of an ended session');
            return next();
          }
          throw new InvalidToken('session ended');
        }

        let user: UserModel | undefined;
        try {
          user = await userRead;
        } catch (error) {
          if (error instanceof DoesNotExistError) {
            throw new InvalidToken('User not found', { cause: error });
          }
          // A broken lookup, like a database outage, is not a routine 401
          logger.error(error, 'could not get the user of the session');
          throw new InvalidToken('Could not get the user', { cause: error });
        }
        if (!user) {
          throw new InvalidToken('User not found');
        }

        const tokenLifetimeMs = decoded.exp! * 1000 - decoded.iat! * 1000;
        const remainingMs = decoded.exp! * 1000 - Date.now();
        const shouldRefresh = remainingMs < tokenLifetimeMs * 0.25;

        if (shouldRefresh) {
          await providerContext.login(req, res, user, true);
        }

        setCurrentUser(user);
        setSessionId(verifiedSessionId);

        next();
      } catch (error: any) {
        /* v8 ignore next -- @preserve */
        if (error instanceof InvalidToken) {
          // A routine 401, like an expired session: not an error
          logger.warn(`authentication failed: ${error.message}`);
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
            return res.redirect(getLoginUrl(req));
          }
          return next(Unauthorized('Invalid token', { cause: error }));
        }

        logger.error(error);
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
        // A routine 401 or 403 is not an error
        if (error instanceof PermissionDenied) {
          logger.warn(`authorization failed: ${error.message}`);
          if (prefersHtml(req)) {
            // Without `next`: the user is logged in, so a login page that
            // sends them on to it would make a loop.
            return res.redirect(loginUrl);
          }
          return next(Forbidden('Permission denied', { cause: error }));
        }
        /* v8 ignore next -- @preserve */
        if (error instanceof InvalidToken) {
          logger.warn(`authorization failed: ${error.message}`);
          if (prefersHtml(req)) {
            return res.redirect(getLoginUrl(req));
          }
          return next(
            Unauthorized(`Invalid token: ${error.message}`, { cause: error }),
          );
        }

        logger.error(error);
        next(error);
      }
    };
  }

  async function createOtp(user: UserModel) {
    const otp = crypto.randomInt(100_000, 1_000_000).toString();
    const challengeId = crypto.randomUUID();
    const otpHash = sha256(otp);
    const tokenEpoch = await getTokenEpoch(user.id);

    await tokenStorage.set(
      `otp:${challengeId}`,
      JSON.stringify({
        uid: String(user.id),
        otpHash,
        attempts: 0,
        maxAttempts: config.AUTH_OTP_MAX_ATTEMPTS,
        ...(tokenEpoch ? { te: tokenEpoch } : {}),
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
        te?: string;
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

      if (await isTokenEnded(parsedChallenge.uid, parsedChallenge.te)) {
        await tokenStorage.invalidate(key);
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

      const tokenEpoch = await getTokenEpoch(uid);
      const randomBytes = crypto.randomBytes(32).toString('hex');
      const payload = {
        v: '1',
        uid,
        r: randomBytes,
        ...(purpose === undefined ? {} : { purpose }),
        ...(tokenEpoch ? { te: tokenEpoch } : {}),
      };
      const signature = crypto
        .createHmac('sha256', getJwtSecret())
        .update(JSON.stringify(payload))
        .digest('base64')
        .slice(0, 12);

      // `hideTemporaryTokens()` finds them in the logs by how they start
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

    if (await isTokenEnded(storedUid, decoded.payload.te)) {
      await tokenStorage.invalidate(token);
      throw new InvalidToken('Invalid token not found');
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
    createRouter: () => createAuthRouter(),
    useCurrentUser,
    useSessionId,
    middleware,
    createTemporaryToken,
    verifyTemporaryToken,
    decodeTemporaryToken,
    createOtp,
    verifyOtp,
    logout,
    createSession,
    listSessions,
    endSession,
    endSessions,
    endTemporaryTokens,
    setSessionTokenVersion: (version: string) => {
      sessionTokenVersion = version;
    },
    assertConfig: () => {
      getJwtSecret();
    },
  };
}
