import { type IncomingHttpHeaders } from 'node:http';

/**
 * The part of a request that auth, CSRF and rate limits read. Express' `req`
 * has it, and `@devmoods/express-extras/hono` makes one from the Hono
 * context, so the same code runs on both.
 */
export interface HttpRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  cookies?: Record<string, string | undefined>;
  /** With `trust proxy`, from `X-Forwarded-For`. */
  ip?: string | undefined;
  /** With `trust proxy`, from `X-Forwarded-Host`. */
  host?: string | undefined;
  /** With `trust proxy`, from `X-Forwarded-Proto`. */
  protocol: string;
  body?: any;
  get(name: string): string | undefined;
  accepts(types: string[]): string | false;
}

export interface HttpCookieOptions {
  /** In milliseconds, like Express. */
  maxAge?: number;
  expires?: Date;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: 'strict' | 'lax' | 'none' | boolean;
  path?: string;
}

/** The part of a response that auth, CSRF and rate limits write. */
export interface HttpResponse {
  cookie(name: string, value: string, options?: HttpCookieOptions): unknown;
  redirect(url: string): unknown;
  setHeader(name: string, value: string): unknown;
}

export type HttpNext = (error?: unknown) => void;

/**
 * Middleware that only reads the request and sets cookies, headers or a
 * redirect, so it works on Express and on Hono.
 */
export type HttpHandler = (
  req: HttpRequest,
  res: HttpResponse,
  next: HttpNext,
) => unknown;
