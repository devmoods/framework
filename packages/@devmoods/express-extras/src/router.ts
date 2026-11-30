import { type StandardSchemaV1 } from '@standard-schema/spec';
import {
  Router,
  type Application,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from 'express';

import { asyncMiddleware } from './middleware.js';
import {
  validateStandardSchema,
  type ValidateStandardSchemaMiddleware,
  type ValidationSpec,
} from './validate.js';

type ResponseHeaders = Record<string, string>;

type HttpResponseCode = number;

type ResponseWrapper<TResponseBody> =
  | TResponseBody
  | TResponseBody[]
  | HttpResponseCode
  | [HttpResponseCode, TResponseBody]
  | [HttpResponseCode, TResponseBody, ResponseHeaders];

type Prettify<T> = {
  [K in keyof T]: T[K];
} & {};

type ParamEntry<Param extends string> = Param extends `${infer P}?`
  ? { [K in P]?: string }
  : Param extends `"${infer P}"`
    ? { [K in P]: string }
    : { [K in Param]: string };

type ExtractNamedParams<Path extends string> =
  Path extends `${string}:${infer Param}/${infer Rest}`
    ? ParamEntry<Param> & ExtractNamedParams<`/${Rest}`>
    : Path extends `${string}:${infer Param}`
      ? ParamEntry<Param>
      : {};

// The name of a wildcard ends at a . or -, as in /*path.js.
type WildcardName<Name extends string> = Name extends `${infer N}.${string}`
  ? WildcardName<N>
  : Name extends `${infer N}-${string}`
    ? WildcardName<N>
    : Name;

// *name of Express 5. Its value is the list of path segments. A * with no
// name after it, like /*.js or :name(.*) in Express 4, is no param.
type WildcardEntry<Name extends string> =
  WildcardName<Name> extends
    | ''
    | `${'(' | ')' | '*' | '?' | ':' | '"'}${string}`
    ? {}
    : { [K in WildcardName<Name>]: string[] };

type ExtractWildcards<Path extends string> =
  Path extends `${string}*${infer Name}/${infer Rest}`
    ? WildcardEntry<Name> & ExtractWildcards<`/${Rest}`>
    : Path extends `${string}*${infer Name}`
      ? WildcardEntry<Name>
      : {};

type RemoveBraces<Path extends string> = Path extends `${infer A}{${infer B}`
  ? RemoveBraces<`${A}${B}`>
  : Path extends `${infer A}}${infer B}`
    ? RemoveBraces<`${A}${B}`>
    : Path;

// An escaped character, like \* or \:, is just text. The special ones are
// left out, so they are not read as params.
type RemoveEscapes<Path extends string> =
  Path extends `${infer A}\\${infer Escaped}${infer B}`
    ? `${A}${Escaped extends ':' | '*' | '{' | '}' ? '' : Escaped}${RemoveEscapes<B>}`
    : Path;

type ExtractPlainParams<Path extends string> = ExtractNamedParams<
  RemoveBraces<Path>
> &
  ExtractWildcards<RemoveBraces<Path>>;

/**
 * The params in the {optional} parts of Express 5 paths are optional.
 * Exported, so TypeScript can name it in the types it writes for apps,
 * instead of writing out the whole recursive type.
 */
export type ExtractGroupedParams<Path extends string> =
  Path extends `${infer Before}{${infer Group}}${infer After}`
    ? ExtractPlainParams<Before> &
        Partial<ExtractPlainParams<Group>> &
        ExtractGroupedParams<After>
    : ExtractPlainParams<Path>;

export type ExtractParams<Path extends string> = Prettify<
  // Escapes first, so an escaped brace is not read as a group
  ExtractGroupedParams<RemoveEscapes<Path>>
>;

export type TypedRequestHandler<
  Params,
  ResponseBodySchema extends StandardSchemaV1 | undefined,
  RequestBodySchema extends StandardSchemaV1 | undefined,
  RequestQuery extends StandardSchemaV1 | undefined,
  RequestParamsSchema extends StandardSchemaV1 | undefined = undefined,
> = (
  req: Request<
    RequestParamsSchema extends StandardSchemaV1<any>
      ? Prettify<
          Omit<
            Params,
            keyof StandardSchemaV1.InferOutput<RequestParamsSchema>
          > &
            StandardSchemaV1.InferOutput<RequestParamsSchema>
        >
      : Params,
    any,
    RequestBodySchema extends StandardSchemaV1<any>
      ? StandardSchemaV1.InferOutput<RequestBodySchema>
      : unknown,
    RequestQuery extends StandardSchemaV1<any>
      ? StandardSchemaV1.InferOutput<RequestQuery>
      : Record<string, string | string[]>
  >,
  res: Response<
    ResponseBodySchema extends StandardSchemaV1<any>
      ? StandardSchemaV1.InferOutput<ResponseBodySchema>
      : unknown
  >,
  next: NextFunction,
) =>
  | ResponseWrapper<
      ResponseBodySchema extends StandardSchemaV1<any>
        ? StandardSchemaV1.InferOutput<ResponseBodySchema>
        : unknown
    >
  | Promise<
      ResponseWrapper<
        ResponseBodySchema extends StandardSchemaV1<any>
          ? StandardSchemaV1.InferOutput<ResponseBodySchema>
          : unknown
      >
    >;

type AnyRequestHandler = RequestHandler<any, any, any, any, any>;

export type RouteMethod = 'get' | 'post' | 'put' | 'delete';

/**
 * A route of a typed router, with the full path from where the router is
 * mounted. parseRoutes() and toOpenAPISpec() are made from these.
 */
export interface RouteDefinition {
  method: RouteMethod;
  path: string;
  metadata: ValidateStandardSchemaMiddleware['metadata'];
}

type Registry = RegistryEntry[];

type RegistryEntry =
  | { type: 'route'; route: RouteDefinition }
  | { type: 'mount'; path: string; registry: Registry };

// The routes and mounted typed routers of a typed router, in the order they
// were added. Kept on both the TypedRouter and its Express router, so
// use('/path', x.getRouter()) also finds the routes of x. Symbol.for(), so
// it also works when the app has more than one copy of this package.
const registryKey = Symbol.for('@devmoods/express-extras/routes');

const getRegistry = (value: unknown): Registry | undefined =>
  value != null
    ? (value as { [registryKey]?: Registry })[registryKey]
    : undefined;

const joinPaths = (prefix: string, path: string) =>
  `${prefix}${path}`.replace(/\/{2,}/g, '/');

const toMountEntries = (path: string, handlers: unknown[]): RegistryEntry[] =>
  handlers.flatMap((handler) => {
    const registry = getRegistry(handler);
    return registry ? [{ type: 'mount' as const, path, registry }] : [];
  });

// A TypedRouter (an object) is mounted with its Express router.
const toExpressHandler = (handler: unknown) =>
  typeof handler === 'object' && getRegistry(handler)
    ? (handler as TypedRouter).router
    : handler;

export class TypedRouter {
  router = Router();

  readonly [registryKey]: Registry = [];

  constructor() {
    Object.defineProperty(this.router, registryKey, {
      value: this[registryKey],
    });
  }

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
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('get', path, validation, ...(middleware as any));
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
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('post', path, validation, ...(middleware as any));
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
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('put', path, validation, ...(middleware as any));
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
    ...middleware: [
      ...RequestHandler[],
      TypedRequestHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ) {
    return this.#handle('delete', path, validation, ...(middleware as any));
  }

  #handle<
    Path extends string,
    RequestBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    ResponseBodySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestQuerySchema extends StandardSchemaV1<any> | undefined = undefined,
    RequestParamsSchema extends StandardSchemaV1<any> | undefined = undefined,
  >(
    method: 'get' | 'post' | 'put' | 'delete',
    path: Path,
    validation: ValidationSpec<
      RequestBodySchema,
      ResponseBodySchema,
      RequestQuerySchema,
      RequestParamsSchema
    >,
    ...middleware: RequestHandler[]
  ): this {
    const handler = middleware.pop();
    const validator = validateStandardSchema(
      {
        body: validation.request,
        query: validation.query,
        params: validation.params,
        response: validation.response,
      },
      { successStatus: validation.successStatus },
    );
    this.router[method](
      path,
      validator,
      ...middleware,
      asyncMiddleware(handler as any),
    );
    this[registryKey].push({
      type: 'route',
      route: {
        method,
        path,
        // Schemas of validateBody() and the like in the middleware go in
        // the spec too; the last one wins.
        metadata: Object.assign(
          {},
          validator.metadata,
          ...middleware.map(
            (m) => (m as Partial<ValidateStandardSchemaMiddleware>).metadata,
          ),
        ),
      },
    });

    return this;
  }

  use(...middleware: Array<RequestHandler | TypedRouter>): this;
  use(path: string, ...middleware: Array<RequestHandler | TypedRouter>): this;
  // Handlers with other params or query, like the ones from route().
  use(...middleware: Array<AnyRequestHandler | TypedRouter>): this;
  use(
    path: string,
    ...middleware: Array<AnyRequestHandler | TypedRouter>
  ): this;
  use(...args: unknown[]): this {
    const [path, handlers] =
      typeof args[0] === 'string' ? [args[0], args.slice(1)] : ['', args];
    this[registryKey].push(...toMountEntries(path, handlers));
    this.router.use(
      ...((path ? [path] : []) as []),
      ...(handlers.map(toExpressHandler) as RequestHandler[]),
    );
    return this;
  }

  getRouter() {
    return this.router;
  }
}

function collectRoutes(
  registry: Registry,
  prefix: string,
  ancestors: Set<Registry>,
): RouteDefinition[] {
  // A router mounted inside itself would never end.
  if (ancestors.has(registry)) {
    return [];
  }
  const inside = new Set([...ancestors, registry]);
  return registry.flatMap((entry) =>
    entry.type === 'route'
      ? [{ ...entry.route, path: joinPaths(prefix, entry.route.path) }]
      : collectRoutes(entry.registry, joinPaths(prefix, entry.path), inside),
  );
}

/**
 * Same as app.use(path, ...handlers), but it also tells parseRoutes(),
 * toOpenAPISpec(), createDocsRouter() and the routes management command
 * where the typed routers are. Express 5 does not keep the path of a
 * mounted router, so it can not be found from the app afterwards.
 */
export function mount(
  app: Application,
  path: string,
  ...handlers: [
    ...Array<AnyRequestHandler | TypedRouter>,
    AnyRequestHandler | TypedRouter,
  ]
) {
  let registry = getRegistry(app);
  if (!registry) {
    registry = [];
    Object.defineProperty(app, registryKey, { value: registry });
  }
  registry.push(...toMountEntries(path, handlers));
  app.use(path, ...(handlers.map(toExpressHandler) as RequestHandler[]));
  return app;
}

/**
 * The routes of the typed routers mounted on the app with mount(), or of
 * one typed router (paths are then relative to it).
 */
export function getRoutes(source: Application | TypedRouter) {
  const registry = getRegistry(source);
  if (!registry) {
    throw new Error(
      'No routers are mounted on this app with mount(). Use mount(app, path, router) instead of app.use(path, router.getRouter()), so the routes can be found.',
    );
  }
  return collectRoutes(registry, '', new Set());
}

export function createRouter() {
  return new TypedRouter();
}
