import { type IncomingMessage, type ServerResponse } from 'node:http';

import { type StandardSchemaV1 } from '@standard-schema/spec';

import { TrieRouter } from './http/trie.js';
import {
  type Application,
  type MiddlewareHandler,
  type NextFunction,
  type ParsedQs,
  type Request,
  type RequestHandler,
  type Response,
  type TrustProxyOption,
} from './http/types.js';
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
  | [HttpResponseCode, TResponseBody, ResponseHeaders]
  | void;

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
// "quoted" or read with TakeName.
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
      : ParsedQs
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

export type RouteMethod = 'get' | 'post' | 'put' | 'patch' | 'delete' | 'all';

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
// were added. Symbol.for(), so it also works when the app has more than one
// copy of this package.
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

function isValidationSpec(
  value: unknown,
): value is ValidationSpec<any, any, any, any> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface RouteMethodHandler {
  <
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
      ...MiddlewareHandler[],
      TypedRequestHandler<
        ExtractParams<Path>,
        ResponseBodySchema,
        RequestBodySchema,
        RequestQuerySchema,
        RequestParamsSchema
      >,
    ]
  ): TypedRouter;

  <Path extends string>(
    path: Path,
    ...middleware: [
      ...MiddlewareHandler[],
      TypedRequestHandler<
        ExtractParams<Path>,
        undefined,
        undefined,
        undefined,
        undefined
      >,
    ]
  ): TypedRouter;
}

export interface TypedRouter extends Application {
  readonly [registryKey]: Registry;
  get: RouteMethodHandler;
  post: RouteMethodHandler;
  put: RouteMethodHandler;
  patch: RouteMethodHandler;
  delete: RouteMethodHandler;
  all: RouteMethodHandler;
  use(...middleware: RequestHandler[]): this;
  use(path: string, ...middleware: RequestHandler[]): this;
  use(...middleware: Array<RequestHandler | TypedRouter>): this;
  use(path: string, ...middleware: Array<RequestHandler | TypedRouter>): this;
  use(...middleware: Array<MiddlewareHandler | TypedRouter>): this;
  use(
    path: string,
    ...middleware: Array<MiddlewareHandler | TypedRouter>
  ): this;
  readonly trustProxy: TrustProxyOption;
  setTrustProxy(option: TrustProxyOption): this;
}

export function createRouter(): TypedRouter {
  const trie = new TrieRouter();
  const registry: Registry = [];

  const router = function routerHandler(
    req: IncomingMessage,
    res: ServerResponse,
    next?: NextFunction,
  ) {
    trie.handle(req, res, router, next);
  } as TypedRouter;

  Object.defineProperty(router, registryKey, {
    value: registry,
  });

  const handle = (method: RouteMethod, path: string, args: unknown[]) => {
    let validation: ValidationSpec<any, any, any, any> = {};
    let middleware: MiddlewareHandler[];

    if (isValidationSpec(args[0])) {
      validation = args[0];
      middleware = args.slice(1) as MiddlewareHandler[];
    } else {
      middleware = args as MiddlewareHandler[];
    }

    const handler = middleware.pop();
    const hasValidation =
      validation.request != null ||
      validation.query != null ||
      validation.params != null ||
      validation.response != null ||
      validation.successStatus != null;

    const validator = hasValidation
      ? validateStandardSchema(
          {
            body: validation.request,
            query: validation.query,
            params: validation.params,
            response: validation.response,
          },
          { successStatus: validation.successStatus },
        )
      : undefined;

    trie.addRoute(method === 'all' ? '*' : method, path, [
      ...(validator ? [validator] : []),
      ...middleware,
      asyncMiddleware(handler as any),
    ]);

    registry.push({
      type: 'route',
      route: {
        method,
        path,
        // Schemas of validateBody() and the like in the middleware go in
        // the spec too; the last one wins.
        metadata: Object.assign(
          {},
          validator?.metadata,
          ...middleware.map(
            (m) => (m as Partial<ValidateStandardSchemaMiddleware>).metadata,
          ),
        ),
      },
    });

    return router;
  };

  router.get = ((path: string, ...args: unknown[]) =>
    handle('get', path, args)) as RouteMethodHandler;

  router.post = ((path: string, ...args: unknown[]) =>
    handle('post', path, args)) as RouteMethodHandler;

  router.put = ((path: string, ...args: unknown[]) =>
    handle('put', path, args)) as RouteMethodHandler;

  router.patch = ((path: string, ...args: unknown[]) =>
    handle('patch', path, args)) as RouteMethodHandler;

  router.delete = ((path: string, ...args: unknown[]) =>
    handle('delete', path, args)) as RouteMethodHandler;

  router.all = ((path: string, ...args: unknown[]) =>
    handle('all', path, args)) as RouteMethodHandler;

  router.use = (...args: unknown[]) => {
    const [path, handlers] =
      typeof args[0] === 'string' ? [args[0], args.slice(1)] : ['', args];
    registry.push(...toMountEntries(path, handlers));
    trie.addMiddleware(path, handlers as MiddlewareHandler[]);
    return router;
  };

  Object.defineProperty(router, 'trustProxy', {
    get: () => trie.trustProxy,
    enumerable: true,
    configurable: true,
  });

  router.setTrustProxy = (option: TrustProxyOption) => {
    trie.setTrustProxy(option);
    return router;
  };

  return router;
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
 * The routes of a typed router (and any typed routers mounted on it via `.use()`).
 */
export function getRoutes(source: TypedRouter) {
  const registry = getRegistry(source);
  /* v8 ignore next 3 -- @preserve */
  if (!registry) {
    throw new Error(
      'Expected a router created with createRouter() or impress().',
    );
  }
  return collectRoutes(registry, '', new Set());
}
