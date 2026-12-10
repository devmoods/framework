import { type IncomingMessage, type ServerResponse } from 'node:http';

export type ParamsDictionary = Record<string, string | string[]>;

export type ParsedQs = Record<string, string | string[] | undefined>;

export interface CookieOptions {
  maxAge?: number;
  expires?: Date;
  httpOnly?: boolean;
  path?: string;
  domain?: string;
  secure?: boolean;
  sameSite?: boolean | 'lax' | 'strict' | 'none';
  priority?: 'low' | 'medium' | 'high';
  partitioned?: boolean;
  encode?: (val: string) => string;
}

export type TrustProxyFn = (ip: string, hopIndex: number) => boolean;

export type TrustProxyOption =
  | boolean
  | number
  | string
  | string[]
  | TrustProxyFn;

export interface RouteInfo {
  path: string;
  fullPath: string;
}

export interface Request<
  P = ParamsDictionary,
  ResBody = any,
  ReqBody = any,
  ReqQuery = ParsedQs,
> extends IncomingMessage {
  method: string;
  url: string;
  originalUrl: string;
  baseUrl: string;
  path: string;
  params: P;
  query: ReqQuery;
  body: ReqBody;
  cookies: Record<string, string>;
  readonly ip: string | undefined;
  readonly protocol: string;
  readonly secure: boolean;
  readonly host: string;
  route?: RouteInfo;
  app: Application;
  get(name: string): string | undefined;
  accepts(types: string | string[]): string | false;
  /** @internal */
  __resBodyBrand?: ResBody;
}

export interface Response<ResBody = any> extends ServerResponse {
  status(code: number): this;
  json(body: ResBody): this;
  send(body?: ResBody | Buffer | string | number | boolean | null): this;
  redirect(url: string): void;
  redirect(status: number, url: string): void;
  cookie(name: string, value: string, options?: CookieOptions): this;
  append(field: string, value: string | string[]): this;
}

export type NextFunction = (err?: any) => void;

export type RequestHandler<
  P = ParamsDictionary,
  ResBody = any,
  ReqBody = any,
  ReqQuery = ParsedQs,
> = (
  req: Request<P, ResBody, ReqBody, ReqQuery>,
  res: Response<ResBody>,
  next: NextFunction,
) => unknown;

export type ErrorRequestHandler<
  P = ParamsDictionary,
  ResBody = any,
  ReqBody = any,
  ReqQuery = ParsedQs,
> = (
  err: any,
  req: Request<P, ResBody, ReqBody, ReqQuery>,
  res: Response<ResBody>,
  next: NextFunction,
) => unknown;

export type ConnectMiddleware = (
  req: IncomingMessage,
  res: ServerResponse,
  next: (err?: any) => void,
) => unknown;

export type ConnectErrorMiddleware = (
  err: any,
  req: IncomingMessage,
  res: ServerResponse,
  next: (err?: any) => void,
) => unknown;

export type MiddlewareHandler =
  | RequestHandler<any, any, any, any>
  | ErrorRequestHandler<any, any, any, any>
  | ConnectMiddleware
  | ConnectErrorMiddleware;

export interface Application {
  (req: IncomingMessage, res: ServerResponse, next?: NextFunction): void;
}
