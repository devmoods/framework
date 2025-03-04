import { standardValidate } from '@devmoods/fetch';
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
import { validateBody, validateQuery } from './validate.js';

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

export class EndpointSpec<
  Path extends string,
  RequestBody,
  ResponseBody,
  RequestQuery,
  TRequestSchema extends StandardSchemaV1<RequestBody>,
  TResponseSchema extends StandardSchemaV1<ResponseBody>,
  TRequestQuerySchema extends StandardSchemaV1<RequestQuery>,
> {
  #request?: TRequestSchema;
  #response?: TResponseSchema;
  #requestQuery?: TRequestQuerySchema;

  constructor(
    responseBody?: TResponseSchema,
    requestBody?: TRequestSchema,
    requestQuery?: TRequestQuerySchema,
  ) {
    this.#request = requestBody;
    this.#response = responseBody;
    this.#requestQuery = requestQuery;
  }

  async validate(
    request: Request<
      ExtractParams<Path>,
      ResponseBody,
      RequestBody,
      RequestQuery
    >,
  ) {
    if (this.#request) {
      await standardValidate(this.#request, request.body);
    }
    if (this.#requestQuery) {
      await standardValidate(this.#requestQuery, request.query);
    }
    if (this.#response) {
      //
    }
  }

  middlewares() {
    const middlewares: RequestHandler[] = [];
    if (this.#request) {
      // @ts-expect-error foo foo foo
      middlewares.push(validateBody(this.#request));
    }
    if (this.#requestQuery) {
      // @ts-expect-error foo foo foo
      middlewares.push(validateQuery(this.#requestQuery));
    }
    return middlewares;
  }
}

export function validate<
  Path extends string,
  RequestBody,
  ResponseBody,
  RequestQuery extends Record<string, string>,
  TRequestSchema extends StandardSchemaV1<RequestBody>,
  TResponseSchema extends StandardSchemaV1<ResponseBody>,
  TRequestQuerySchema extends StandardSchemaV1<RequestQuery>,
>(
  responseBody?: TResponseSchema,
  requestBody?: TRequestSchema,
  requestQuery?: TRequestQuerySchema,
) {
  return new EndpointSpec<
    Path,
    RequestBody,
    ResponseBody,
    RequestQuery,
    TRequestSchema,
    TResponseSchema,
    TRequestQuerySchema
  >(responseBody, requestBody, requestQuery);
}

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
    ReqBody,
    ResBody extends AnyResponseBody,
    ReqQuery extends Record<string, string>,
    TRequestSchema extends StandardSchemaV1<ReqBody>,
    TResponseSchema extends StandardSchemaV1<ResBody>,
    TRequestQuerySchema extends StandardSchemaV1<ReqQuery>,
  >(
    path: Path,
    ...middleware: [
      ...(
        | EndpointSpec<
            Path,
            ReqBody,
            ResBody,
            ReqQuery,
            TRequestSchema,
            TResponseSchema,
            TRequestQuerySchema
          >
        | RequestHandler
      )[],
      TypedRequestHandler<
        Path,
        StandardSchemaV1.InferOutput<TRequestSchema>,
        StandardSchemaV1.InferOutput<TResponseSchema>,
        StandardSchemaV1.InferOutput<TRequestQuerySchema>
      >,
    ]
  ): this {
    return this.#handle('get', path, ...middleware);
  }

  /**
   * Register a POST route handler with type-safe path parameters
   */
  post<
    ReqBody,
    ResBody extends AnyResponseBody,
    Path extends string,
    ReqQuery extends Record<string, string>,
    TRequestSchema extends StandardSchemaV1<ReqBody>,
    TResponseSchema extends StandardSchemaV1<ResBody>,
    TRequestQuerySchema extends StandardSchemaV1<ReqQuery>,
  >(
    path: Path,
    ...middleware: [
      ...(
        | EndpointSpec<
            Path,
            ReqBody,
            ResBody,
            ReqQuery,
            TRequestSchema,
            TResponseSchema,
            TRequestQuerySchema
          >
        | RequestHandler
      )[],
      TypedRequestHandler<
        Path,
        StandardSchemaV1.InferOutput<TRequestSchema>,
        StandardSchemaV1.InferOutput<TResponseSchema>,
        StandardSchemaV1.InferOutput<TRequestQuerySchema>
      >,
    ]
  ): this {
    return this.#handle('post', path, ...middleware);
  }

  /**
   * Register a PUT route handler with type-safe path parameters
   */
  put<
    Path extends string,
    ReqBody,
    ResBody extends AnyResponseBody,
    ReqQuery extends Record<string, string>,
    TRequestSchema extends StandardSchemaV1<ReqBody>,
    TResponseSchema extends StandardSchemaV1<ResBody>,
    TRequestQuerySchema extends StandardSchemaV1<ReqQuery>,
  >(
    path: Path,
    ...middleware: [
      ...(
        | EndpointSpec<
            Path,
            ReqBody,
            ResBody,
            ReqQuery,
            TRequestSchema,
            TResponseSchema,
            TRequestQuerySchema
          >
        | RequestHandler
      )[],
      TypedRequestHandler<
        Path,
        StandardSchemaV1.InferOutput<TRequestSchema>,
        StandardSchemaV1.InferOutput<TResponseSchema>,
        StandardSchemaV1.InferOutput<TRequestQuerySchema>
      >,
    ]
  ): this {
    return this.#handle('put', path, ...middleware);
  }

  /**
   * Register a DELETE route handler with type-safe path parameters
   */
  delete<
    Path extends string,
    ReqBody,
    ResBody extends AnyResponseBody,
    ReqQuery extends Record<string, string>,
    TRequestSchema extends StandardSchemaV1<ReqBody>,
    TResponseSchema extends StandardSchemaV1<ResBody>,
    TRequestQuerySchema extends StandardSchemaV1<ReqQuery>,
  >(
    path: Path,
    ...middleware: [
      ...(
        | EndpointSpec<
            Path,
            ReqBody,
            ResBody,
            ReqQuery,
            TRequestSchema,
            TResponseSchema,
            TRequestQuerySchema
          >
        | RequestHandler
      )[],
      TypedRequestHandler<
        Path,
        StandardSchemaV1.InferOutput<TRequestSchema>,
        StandardSchemaV1.InferOutput<TResponseSchema>,
        StandardSchemaV1.InferOutput<TRequestQuerySchema>
      >,
    ]
  ): this {
    return this.#handle('delete', path, ...middleware);
  }

  #handle<
    Path extends string,
    ReqBody,
    ResBody extends AnyResponseBody,
    ReqQuery extends Record<string, string>,
    TRequestSchema extends StandardSchemaV1<ReqBody>,
    TResponseSchema extends StandardSchemaV1<ResBody>,
    TRequestQuerySchema extends StandardSchemaV1<ReqQuery>,
  >(
    method: 'put' | 'post' | 'get' | 'delete',
    path: Path,
    ...middleware: [
      ...(
        | EndpointSpec<
            Path,
            ReqBody,
            ResBody,
            ReqQuery,
            TRequestSchema,
            TResponseSchema,
            TRequestQuerySchema
          >
        | RequestHandler
      )[],
      TypedRequestHandler<
        Path,
        StandardSchemaV1.InferOutput<TRequestSchema>,
        StandardSchemaV1.InferOutput<TResponseSchema>,
        StandardSchemaV1.InferOutput<TRequestQuerySchema>
      >,
    ]
  ): this {
    const handler = middleware.pop() as TypedRequestHandler<
      Path,
      StandardSchemaV1.InferOutput<TRequestSchema>,
      StandardSchemaV1.InferOutput<TResponseSchema>,
      ReqQuery
    >;

    if (middleware[0] instanceof EndpointSpec) {
      const endpointSpec = middleware.shift();
      if (endpointSpec instanceof EndpointSpec) {
        middleware.push(...endpointSpec.middlewares());
      }
    }

    this.router[method](
      `${this.basePath}${path}`,
      ...(middleware as RequestHandler[]),
      asyncMiddleware(handler as unknown as RequestHandler),
    );

    return this;
  }

  /**
   * Add a middleware that runs before route handlers
   */
  use(path: string, ...handlers: RequestHandler[]): this;
  use(path: RequestHandler, ...handlers: RequestHandler[]): this;
  use(path: RequestHandler | string, ...handlers: RequestHandler[]): this {
    this.router.use(path as any, ...handlers);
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
