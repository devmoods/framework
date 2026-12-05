import { type StandardSchemaV1 } from '@standard-schema/spec';
import { type Context, Hono, type MiddlewareHandler } from 'hono';
import {
  type ContentfulStatusCode,
  type StatusCode,
} from 'hono/utils/http-status';

import { readBody, toHttpRequest } from './request.js';

import { doubleCsrfProtection } from '../csrf.js';
import { BadRequest } from '../errors.js';
import { type HttpRequest } from '../http.js';
import {
  type ExtractParams,
  type RouteDefinition,
  routeDefinitionsKey,
  type RouteMethod,
} from '../router.js';
import {
  schemaMetadata,
  validateSchema,
  type ValidateStandardSchemaMiddleware,
  type ValidationSpec,
} from '../validate.js';

type Output<Schema, Otherwise> =
  Schema extends StandardSchemaV1<any>
    ? StandardSchemaV1.InferOutput<Schema>
    : Otherwise;

type Prettify<T> = { [K in keyof T]: T[K] } & {};

/**
 * What a route handler gets first: the request, with params, query and body
 * after validation. The Hono context comes second.
 */
export interface RouteRequest<
  Params = Record<string, string>,
  Query = any,
  Body = any,
> extends HttpRequest {
  params: Params;
  query: Query;
  body: Body;
}

type ResponseHeaders = Record<string, string>;

/**
 * What a handler returns: a body (sent as JSON, or as it is when it is a
 * string), a status, `[status, body]`, `[status, body, headers]`, or a
 * `Response`.
 */
export type RouteResult<ResponseBody> =
  | ResponseBody
  | number
  | [number, ResponseBody]
  | [number, ResponseBody, ResponseHeaders]
  | Response
  | undefined;

export type RouteHandler<
  Params,
  ResponseBodySchema,
  RequestBodySchema,
  RequestQuerySchema,
  RequestParamsSchema,
> = (
  req: RouteRequest<
    RequestParamsSchema extends StandardSchemaV1<any>
      ? Prettify<
          Omit<
            Params,
            keyof StandardSchemaV1.InferOutput<RequestParamsSchema>
          > &
            StandardSchemaV1.InferOutput<RequestParamsSchema>
        >
      : Params,
    Output<RequestQuerySchema, Record<string, string | string[]>>,
    Output<RequestBodySchema, unknown>
  >,
  c: Context,
) =>
  | RouteResult<Output<ResponseBodySchema, unknown>>
  | Promise<RouteResult<Output<ResponseBodySchema, unknown>>>;

const INPUT_KEY = 'devmoods.routeInput';

/** Validation metadata of a route, kept on its first handler. */
const metadataKey = Symbol.for('@devmoods/express-extras/hono-route');

interface RouteMetadata {
  method: RouteMethod;
  metadata: ValidateStandardSchemaMiddleware['metadata'];
}

/** Query values like Express 5 gives them: a list when a name repeats. */
function getQuery(c: Context) {
  const query: Record<string, string | string[]> = {};
  for (const [name, values] of Object.entries(c.req.queries())) {
    query[name] = values.length === 1 ? values[0]! : values;
  }
  return query;
}

function isStatus(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  );
}

function send(
  c: Context,
  body: unknown,
  status: number,
  headers: ResponseHeaders = {},
) {
  // A Response with one of these can not have a body, so it is dropped,
  // like Express does.
  if (body == null || status === 204 || status === 205 || status === 304) {
    return c.body(null, status as StatusCode, headers);
  }
  if (typeof body === 'string') {
    const hasType = Object.keys(headers).some(
      (name) => name.toLowerCase() === 'content-type',
    );
    return c.body(body, status as ContentfulStatusCode, {
      // Like Express' res.send()
      ...(!hasType && { 'Content-Type': 'text/html; charset=utf-8' }),
      ...headers,
    });
  }
  return c.json(body, status as ContentfulStatusCode, headers);
}

/** Turn what a handler returned into a `Response`, like `route()` does. */
export function toResponse(
  c: Context,
  result: unknown,
  successStatus: number | undefined,
) {
  if (result instanceof Response) {
    // With the cookies and headers that middleware set on `c`
    return c.newResponse(result.body, {
      status: result.status as StatusCode,
      headers: result.headers,
    });
  }
  if (result === undefined) {
    return c.body(null, (successStatus ?? 204) as StatusCode);
  }
  if (isStatus(result)) {
    return c.body(null, result as StatusCode);
  }
  if (
    Array.isArray(result) &&
    (result.length === 2 || result.length === 3) &&
    isStatus(result[0]) &&
    (result.length === 2 ||
      (typeof result[2] === 'object' &&
        result[2] !== null &&
        !Array.isArray(result[2])))
  ) {
    const [status, body, headers] = result as [
      number,
      unknown,
      ResponseHeaders?,
    ];
    return send(c, body, status, headers);
  }
  return send(c, result, successStatus ?? 200);
}

/**
 * A router for typed routes, on Hono. Like `createRouter()` for Express, but
 * middleware is Hono middleware, and handlers get `(req, c)`.
 *
 * Hono copies the routes of a router when it is added with `use(path,
 * router)` or `app.route()`, so add it after its routes.
 */
export class TypedRouter {
  readonly app = new Hono();

  get<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestParamsSchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema,
      RequestParamsSchema
    >,
    ...handlers: [
      ...MiddlewareHandler[],
      RouteHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('get', path, validation, handlers);
  }

  post<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestParamsSchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema,
      RequestParamsSchema
    >,
    ...handlers: [
      ...MiddlewareHandler[],
      RouteHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('post', path, validation, handlers);
  }

  put<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestParamsSchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema,
      RequestParamsSchema
    >,
    ...handlers: [
      ...MiddlewareHandler[],
      RouteHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('put', path, validation, handlers);
  }

  patch<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestParamsSchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema,
      RequestParamsSchema
    >,
    ...handlers: [
      ...MiddlewareHandler[],
      RouteHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('patch', path, validation, handlers);
  }

  delete<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestParamsSchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema,
      RequestParamsSchema
    >,
    ...handlers: [
      ...MiddlewareHandler[],
      RouteHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('delete', path, validation, handlers);
  }

  #handle(
    method: RouteMethod,
    path: string,
    validation: ValidationSpec<any, any, any, any>,
    handlers: unknown[],
  ): this {
    const handler = handlers.at(-1) as RouteHandler<any, any, any, any, any>;
    const middleware = handlers.slice(0, -1) as MiddlewareHandler[];
    const schemas = {
      body: validation.request,
      query: validation.query,
      params: validation.params,
    };

    // First, like the validator of the Express router: bad input is a 400
    // before auth and the rest.
    const validate: MiddlewareHandler = async (c, next) => {
      const input: Record<'params' | 'query' | 'body', unknown> = {
        params: c.req.param(),
        query: getQuery(c),
        body: await readBody(c),
      };
      for (const key of ['params', 'query', 'body'] as const) {
        const schema = schemas[key];
        if (schema) {
          const result = await validateSchema(input[key], schema);
          if (!result.isValid) {
            throw BadRequest({ [key]: result.errors });
          }
          input[key] = result.value;
        }
      }
      c.set(INPUT_KEY as never, input as never);
      await next();
    };

    const routeMetadata: RouteMetadata = {
      method,
      metadata: schemaMetadata(
        { ...schemas, response: validation.response },
        { successStatus: validation.successStatus },
      ),
    };
    Object.defineProperty(validate, metadataKey, { value: routeMetadata });

    const run: MiddlewareHandler = async (c) => {
      const input = c.get(INPUT_KEY as never) as Record<string, unknown>;
      const req = Object.assign(toHttpRequest(c, input.body), input);
      // `before()` has checked it, but something in between can have changed
      // the method or the CSRF options.
      await doubleCsrfProtection(req)();
      const result = await handler(req as never, c);
      return toResponse(c, result, validation.successStatus);
    };
    Object.defineProperty(run, 'name', { value: handler.name });

    this.app.on(method.toUpperCase(), path, validate, ...middleware, run);
    return this;
  }

  /**
   * Add middleware, or a router at a path. Like Express, a path is a prefix:
   * `/auth` is also for `/auth/login`.
   */
  use(...items: Array<MiddlewareHandler | TypedRouter>): this;
  use(path: string, ...items: Array<MiddlewareHandler | TypedRouter>): this;
  use(...args: unknown[]): this {
    const [path, items] =
      typeof args[0] === 'string'
        ? [args[0], args.slice(1) as Array<MiddlewareHandler | TypedRouter>]
        : ['', args as Array<MiddlewareHandler | TypedRouter>];
    for (const item of items) {
      if (item instanceof TypedRouter) {
        this.app.route(path || '/', item.app);
      } else if (path) {
        // In Hono, /path/* also matches /path itself.
        this.app.use(`${path.replace(/\/$/, '')}/*`, item);
      } else {
        this.app.use(item);
      }
    }
    return this;
  }

  getRouter() {
    return this.app;
  }

  [routeDefinitionsKey]() {
    return getRoutes(this.app);
  }
}

/**
 * The typed routes of a Hono app, with their full paths, for the OpenAPI
 * spec and the `routes` command. Hono keeps the paths of routers it mounts,
 * so there is no `mount()`.
 */
export function getRoutes(app: Hono<any, any, any>): RouteDefinition[] {
  return app.routes.flatMap(({ path, handler }) => {
    const route = (handler as { [metadataKey]?: RouteMetadata })[metadataKey];
    return route
      ? [{ method: route.method, path, metadata: route.metadata }]
      : [];
  });
}

export function createRouter() {
  return new TypedRouter();
}
