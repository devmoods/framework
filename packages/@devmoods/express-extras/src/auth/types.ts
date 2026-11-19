import { type RequestHandler, type Request, type Response } from 'express';

import { type AccessToken } from './token.js';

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
  payload: { v: '1'; uid: string };
  signature: string;
}

export interface OtpChallenge {
  challengeId: string;
  otp: string;
}

export interface AuthProviderContext<UserModel extends AnyUser> {
  filterUser: AuthOptions<UserModel>['filterUser'];
  tokenStorage: AuthOptions<UserModel>['tokenStorage'];
  setCurrentUser: (user: UserModel) => void;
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
  middleware: (options?: AuthMiddlewareOptions<UserModel>) => RequestHandler;
  login: (
    req: Request,
    res: Response,
    user: UserModel,
    isRefresh?: boolean,
  ) => Promise<AccessToken>;
  /** End all sessions of the user. */
  endSessions(userId: UserModel['id']): Promise<void>;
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
