import { type StandardSchemaV1 } from '@standard-schema/spec';
import {
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
  type Router as ExpressRouter,
  Router as ExpressBaseRouter,
} from 'express';

import { asyncMiddleware } from './middleware.js';

type ResponseHeaders = Record<string, string>;

type AnyResponseBody = Record<string, any> | string;

type HttpResponseCode = number;

type ResponseWrapper<TResponseBody> =
  | TResponseBody
  | TResponseBody[]
  | HttpResponseCode
  | [HttpResponseCode, TResponseBody]
  | [HttpResponseCode, TResponseBody, ResponseHeaders];

// Type for route parameters extracted from path template
type ExtractParams<Path extends string> =
  Path extends `${string}:${infer Param}/${infer Rest}`
    ? {
        [K in Param extends `${infer P}?` ? P : Param]: string;
      } & ExtractParams<`/${Rest}`>
    : Path extends `${string}:${infer Param}`
      ? { [K in Param extends `${infer P}?` ? P : Param]: string }
      : {};

// Type-safe handler that knows about the route parameters
type TypedRequestHandler<
  Path extends string,
  ReqBody,
  ResBody extends AnyResponseBody,
  ReqQuery,
> = (
  req: Request<ExtractParams<Path>, ResBody, ReqBody, ReqQuery>,
  res: Response<ResBody>,
  next: NextFunction,
) => ResponseWrapper<ResBody> | Promise<ResponseWrapper<ResBody>>;

class TypedRouter<BasePath extends string = ''> {
  private router: ExpressRouter;
  private basePath: string;

  constructor(basePath: BasePath = '' as BasePath) {
    this.router = ExpressBaseRouter();
    this.basePath = basePath;
  }

  /**
   * Register a GET route handler with type-safe path parameters
   */
  get<
    Path extends string,
    ResBody extends AnyResponseBody,
    ReqQuery extends Record<string, string | string[]>,
    TResponseSchema extends StandardSchemaV1<ResBody>,
  >(
    path: Path,
    responseSchema: TResponseSchema,
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<
        Path,
        {},
        StandardSchemaV1.InferOutput<TResponseSchema>,
        ReqQuery
      >,
    ]
  ): this {
    const handler = middleware.pop() as TypedRequestHandler<
      Path,
      {},
      StandardSchemaV1.InferOutput<TResponseSchema>,
      ReqQuery
    >;
    this.router.get(
      `${this.basePath}${path}`,
      ...(middleware as RequestHandler[]),
      asyncMiddleware(handler as unknown as RequestHandler),
    );
    return this;
  }

  /**
   * Register a POST route handler with type-safe path parameters
   */
  post<
    ReqBody,
    ResBody extends AnyResponseBody,
    Path extends string,
    ReqQuery extends Record<string, string | string[]>,
    TRequestSchema extends StandardSchemaV1<ReqBody>,
    TResponseSchema extends StandardSchemaV1<ResBody>,
  >(
    path: Path,
    requestSchema: TRequestSchema,
    responseSchema: TResponseSchema,
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<
        Path,
        StandardSchemaV1.InferOutput<TRequestSchema>,
        StandardSchemaV1.InferOutput<TResponseSchema>,
        ReqQuery
      >,
    ]
  ): this {
    const handler = middleware.pop() as TypedRequestHandler<
      Path,
      StandardSchemaV1.InferOutput<TRequestSchema>,
      StandardSchemaV1.InferOutput<TResponseSchema>,
      ReqQuery
    >;
    this.router.post(
      `${this.basePath}${path}`,
      ...(middleware as RequestHandler[]),
      asyncMiddleware(handler as unknown as RequestHandler),
    );
    return this;
  }

  /**
   * Register a PUT route handler with type-safe path parameters
   */
  put<
    Path extends string,
    ReqBody,
    ResBody extends AnyResponseBody,
    ReqQuery extends Record<string, string | string[]>,
    TRequestSchema extends StandardSchemaV1<ReqBody>,
    TResponseSchema extends StandardSchemaV1<ResBody>,
  >(
    path: Path,
    requestSchema: TRequestSchema,
    responseSchema: TResponseSchema,
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<
        Path,
        StandardSchemaV1.InferOutput<TRequestSchema>,
        StandardSchemaV1.InferOutput<TResponseSchema>,
        ReqQuery
      >,
    ]
  ): this {
    const handler = middleware.pop() as TypedRequestHandler<
      Path,
      StandardSchemaV1.InferOutput<TRequestSchema>,
      StandardSchemaV1.InferOutput<TResponseSchema>,
      ReqQuery
    >;
    this.router.put(
      `${this.basePath}${path}`,
      ...(middleware as RequestHandler[]),
      asyncMiddleware(handler as unknown as RequestHandler),
    );
    return this;
  }

  /**
   * Register a DELETE route handler with type-safe path parameters
   */
  delete<
    Path extends string,
    ReqBody,
    ResBody extends AnyResponseBody,
    ReqQuery,
  >(
    path: Path,
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<Path, ReqBody, ResBody, ReqQuery>,
    ]
  ): this {
    const handler = middleware.pop() as TypedRequestHandler<
      Path,
      ReqBody,
      ResBody,
      ReqQuery
    >;
    this.router.delete(
      `${this.basePath}${path}`,
      ...(middleware as RequestHandler[]),
      asyncMiddleware(handler as unknown as RequestHandler),
    );
    return this;
  }

  /**
   * Add a middleware that runs before route handlers
   */
  use(...handlers: RequestHandler[]): this {
    this.router.use(...handlers);
    return this;
  }

  /**
   * Get the underlying Express router instance
   */
  getRouter(): ExpressRouter {
    return this.router;
  }
}

/**
 * Create a new typed router instance
 */
export function createRouter<BasePath extends string = ''>(
  basePath: BasePath = '' as BasePath,
): TypedRouter<BasePath> {
  return new TypedRouter<BasePath>(basePath);
}

export { TypedRouter };
