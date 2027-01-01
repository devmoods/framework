import { type AccessToken } from './token.js';

import {
  type Request,
  type RequestHandler,
  type Response,
} from '../http/types.js';
import { type TypedRouter } from '../router.js';

export interface AnyUser {
  id: string | number;
  [key: string]: any;
}

export abstract class TokenStorage {
  /** Store a token for the given number of seconds. */
  abstract set(
    token: string,
    userId: string,
    expiresInSeconds: number,
  ): Promise<void>;

  /**
   * Store a token if it does not exist (or has expired). Resolves to `false`
   * if it exists, and then does nothing.
   *
   * Override it with something atomic, like `SET` with `NX` in Redis. This one
   * is not: of two calls at the same time, one can write over the other.
   */
  async add(
    token: string,
    value: string,
    expiresInSeconds: number,
  ): Promise<boolean> {
    if ((await this.get(token)) != null) {
      return false;
    }
    await this.set(token, value, expiresInSeconds);
    return true;
  }

  abstract get(token: string): Promise<string | null>;
  abstract invalidate(token: string): Promise<void>;

  /**
   * Atomically replace the stored value with `value` if it currently equals
   * `expected`. A `null` value deletes the token. The remaining expiry is
   * preserved. Resolves to `true` if the swap happened.
   */
  abstract compareAndSwap(
    token: string,
    expected: string,
    value: string | null,
  ): Promise<boolean>;

  /**
   * Atomically reset the expiry of an existing token. Resolves to `false`
   * if the token does not exist (or has expired), and then does nothing.
   */
  abstract touch(token: string, expiresInSeconds: number): Promise<boolean>;
}

export interface AuthLoginMetadata {
  ip: string;
  userAgent: string;
  sessionId: string;
}

/** Where a session was started from. */
export type AuthSessionMetadata = Partial<
  Pick<AuthLoginMetadata, 'ip' | 'userAgent'>
>;

export interface AuthSession {
  id: string;
  startedAt: Date;
  /**
   * When the session last got a new token. This is not each time it is used:
   * see "List the sessions of a user" in `docs/auth.md`.
   */
  refreshedAt: Date;
  /** Of the login. Not set for a session made without it. */
  ip?: string;
  /** Of the login, up to 512 characters. */
  userAgent?: string;
}

export interface EndSessionsOptions {
  /** Id of a session to keep, like `auth.useSessionId()`. */
  except?: string;
}

export interface AuthOptions<UserModel extends AnyUser> {
  /**
   * Throw a `DoesNotExistError` for a user that is gone: the request gets a
   * `401`, logged at `warn`. Another error gives a `401` too, but is logged
   * at `error`.
   *
   * Only read the user here. It is called while the session is read, so also
   * for a valid token where the session has ended.
   */
  getUserById(id: string): Promise<UserModel>;
  providers: AuthProvider<UserModel>[];
  tokenStorage: TokenStorage;
  filterUser(user: UserModel): Partial<UserModel>;
  /**
   * The login page. Pages that need a login redirect here with the path of the
   * page as `?next=`. Default `/`.
   */
  loginUrl?: string;
  onUserLoggedIn?: (
    user: UserModel,
    metadata: AuthLoginMetadata,
  ) => Promise<void>;
  sessionTokenVersion?: string;
}

export interface DecodedTemporaryToken {
  payload: {
    v: '1';
    uid: string;
    purpose?: string;
    /** See `endTemporaryTokens` */
    te?: string;
  };
  signature: string;
}

/**
 * What a temporary token is for. The named ones are used by the built-in
 * providers. Use your own for other things, like `'invite'`.
 */
export type TemporaryTokenPurpose =
  | 'password-reset'
  | 'verify-email'
  | 'passwordless-login'
  | 'google-login'
  | (string & {});

export interface CreateTemporaryTokenOptions {
  /**
   * The token only works where this purpose is asked for. A token without a
   * purpose works for all of them.
   */
  purpose?: TemporaryTokenPurpose;
}

export interface VerifyTemporaryTokenOptions {
  /**
   * What the token must be for. Tokens without a purpose are also accepted.
   * When not set, only tokens without a purpose are accepted.
   */
  purpose?: TemporaryTokenPurpose;
  /** Use up the token, so it only works once. Default `true`. */
  consume?: boolean;
}

export interface OtpChallenge {
  challengeId: string;
  otp: string;
}

export interface AuthProviderContext<UserModel extends AnyUser> {
  filterUser: AuthOptions<UserModel>['filterUser'];
  /** The login page, `/` when the app has not set it. */
  loginUrl: string;
  tokenStorage: AuthOptions<UserModel>['tokenStorage'];
  setCurrentUser: (user: UserModel) => void;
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
  middleware: (options?: AuthMiddlewareOptions<UserModel>) => RequestHandler;
  login: (
    req: Request,
    res: Response,
    user: UserModel,
    isRefresh?: boolean,
  ) => Promise<AccessToken>;
  /** End all sessions of the user, or all but one. */
  endSessions(
    userId: UserModel['id'],
    options?: EndSessionsOptions,
  ): Promise<void>;
  /** End all temporary tokens and OTP challenges of the user. */
  endTemporaryTokens(userId: UserModel['id']): Promise<void>;
  getUserById(id: string): Promise<UserModel>;
  jitter(duration?: number): Promise<void>;
}

export interface AuthProvider<UserModel extends AnyUser> {
  setupRoutes(
    router: TypedRouter,
    context: AuthProviderContext<UserModel>,
  ): void;
}

export type AuthIsAllowedFn<UserModel extends AnyUser> = (
  user: UserModel,
) => Promise<boolean> | boolean;

// oxlint-disable-next-line @typescript-eslint/no-unused-vars
export type AuthMiddlewareOptions<UserModel extends AnyUser> = false | {};
