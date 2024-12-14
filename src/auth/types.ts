import { type RequestHandler, type Router, type Response } from 'express';

import { type RedisClient } from '../redis.js';

export type AnyUser = Record<string, any>;

export interface AuthOptions<UserModel extends AnyUser> {
  getUserByToken(token: Record<string, any>): Promise<UserModel>;
  providers: AuthProvider<UserModel>[];
  redis: RedisClient;
  filterUser(user: UserModel): Partial<UserModel>;
  loginUrl?: string;
}

export interface AuthProviderContext<UserModel extends AnyUser> {
  filterUser: AuthOptions<UserModel>['filterUser'];
  redis: AuthOptions<UserModel>['redis'];
  setCurrentUser: (user: UserModel) => void;
  createTemporaryToken(user: UserModel): Promise<string>;
  middleware: (options?: AuthMiddlewareOptions<UserModel>) => RequestHandler;
  login: (res: Response, user: UserModel) => Promise<{ token: string }>;
}

export interface AuthProvider<UserModel extends AnyUser> {
  setupRoutes(router: Router, context: AuthProviderContext<UserModel>): void;
}

export type AuthMiddlewareOptions<UserModel extends AnyUser> =
  | false
  | {
      isAuthorized?: (user: UserModel) => Promise<boolean> | boolean;
    };
