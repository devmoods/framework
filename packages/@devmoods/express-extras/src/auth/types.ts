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

export interface AuthOptions<UserModel extends AnyUser> {
  /**
   * Throw a `DoesNotExistError` for a user that is gone: the request gets a
   * `401`, logged at `warn`. Another error gives a `401` too, but is logged
   * at `error`.
   */
  getUserById(id: string): Promise<UserModel>;
  providers: AuthProvider<UserModel>[];
  tokenStorage: TokenStorage;
  filterUser(user: UserModel): Partial<UserModel>;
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
  /** End all sessions of the user. */
  endSessions(userId: UserModel['id']): Promise<void>;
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
