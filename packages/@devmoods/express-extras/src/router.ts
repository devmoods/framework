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

// A param name ends at the first character that can not be in a name, as
// in Express: /:file.:ext has the params file and ext. Letters outside
// ASCII are read as part of the name.
type NameEnd =
  | ' '
  | '!'
  | '"'
  | '#'
  | '%'
  | '&'
  | "'"
  | '('
  | ')'
  | '*'
  | '+'
  | ','
  | '-'
  | '.'
  | '/'
  | ':'
  | ';'
  | '<'
  | '='
  | '>'
  | '?'
  | '@'
  | '['
  | '\\'
  | ']'
  | '^'
  | '`'
  | '{'
  | '|'
  | '}'
  | '~';

type TakeName<
  Rest extends string,
  Name extends string = '',
> = Rest extends `${infer Char}${infer After}`
  ? Char extends NameEnd
    ? [Name, Rest]
    : TakeName<After, `${Name}${Char}`>
  : [Name, Rest];

// The params after each : (or * for wildcards) in the path. A name is
// "quoted" or read with TakeName. Express throws on a : or * with no name,
// so it gives no param here.
type ExtractNames<
  Path extends string,
  Marker extends ':' | '*',
  Value,
> = Path extends `${string}${Marker}${infer Rest}`
  ? Rest extends `"${infer Name}"${infer After}`
    ? { [K in Name]: Value } & ExtractNames<After, Marker, Value>
    : TakeName<Rest> extends [
          infer Name extends string,
          infer After extends string,
        ]
      ? (Name extends '' ? {} : { [K in Name]: Value }) &
          ExtractNames<After, Marker, Value>
      : never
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

// The value of a *name wildcard is the list of path segments.
type ExtractPlainParams<Path extends string> = ExtractNames<
  RemoveBraces<Path>,
  ':',
  string
> &
  ExtractNames<RemoveBraces<Path>, '*', string[]>;

/**
 * The params in the {optional} parts of a path are optional.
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

export type RouteMethod = 'get' | 'post' | 'put' | 'patch' | 'delete';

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
    return this.#handle('patch', path, validation, ...(middleware as any));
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
    method: RouteMethod,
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
 * where the typed routers are. Express does not keep the path of a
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
 * A key for an object that lists its own routes, like a Hono app from
 * `@devmoods/express-extras/hono`. getRoutes() calls it.
 */
export const routeDefinitionsKey = Symbol.for(
  '@devmoods/express-extras/route-definitions',
);

export interface RouteDefinitionSource {
  [routeDefinitionsKey](): RouteDefinition[];
}

/**
 * The routes of the typed routers mounted on the app with mount(), or of
 * one typed router (paths are then relative to it).
 */
export function getRoutes(
  source: Application | TypedRouter | RouteDefinitionSource,
) {
  if (routeDefinitionsKey in source) {
    return source[routeDefinitionsKey]();
  }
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
