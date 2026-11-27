import { type Application, type Router } from 'express';

import { route } from './middleware.js';

export function createDocsRouter(
  app: Application,
  extras: Record<string, any> = {},
) {
  const { title, version, description, ...rest } = extras;
  return route(async () => {
    return {
      ...rest,
      ...toOpenAPISpec(app, {
        title: title || 'API Documentation',
        version: version || '1.0.0',
        description,
      }),
    };
  });
}

export function parseRoutes(app: Application) {
  return new ExpressPathParser(app).getPaths().map((routeMetadata) => {
    const { method, path, pathParams, metadata } = routeMetadata;
    return {
      method: method.toLocaleUpperCase(),
      path,
      params: buildPathParamsSchema(
        pathParams,
        metadata
          ?.filter(
            (m) => typeof m === 'object' && m != null && 'paramsSchema' in m,
          )
          .at(-1)?.paramsSchema ?? null,
      ),
      query:
        metadata
          ?.filter(
            (m) => typeof m === 'object' && m != null && 'querySchema' in m,
          )
          .at(-1)?.querySchema ?? null,
      body:
        metadata
          ?.filter(
            (m) => typeof m === 'object' && m != null && 'bodySchema' in m,
          )
          .at(-1)?.bodySchema ?? null,
      response:
        metadata
          ?.filter(
            (m) => typeof m === 'object' && m != null && 'responseSchema' in m,
          )
          .at(-1)?.responseSchema ?? null,
      successStatus:
        metadata
          ?.filter(
            (m) => typeof m === 'object' && m != null && 'successStatus' in m,
          )
          .at(-1)?.successStatus ?? null,
    };
  });
}

const buildPathParamsSchema = (
  pathParams: Parameter[],
  paramsSchema: { properties?: Record<string, unknown> } | null,
) => {
  const required: string[] = [];
  const params: string[] = [];

  for (const param of pathParams) {
    /* v8 ignore next -- @preserve */
    if (param.in !== 'path') {
      continue;
    }
    params.push(param.name);
    if (param.required) {
      required.push(param.name);
    }
  }

  if (params.length === 0) {
    return null;
  }

  return {
    type: 'object',
    properties: Object.fromEntries(
      params.map((p) => [
        p,
        paramsSchema?.properties?.[p] ?? { type: 'string' },
      ]),
    ),
    required,
  };
};

interface Route {
  stack: Layer[];
  metadata?: any;
  name: string;
  path?: string;
}

interface Layer {
  handle?: Route | Router;
  stack: Layer[];
  route: Route;
  name: string;
  params?: string[];
  path?: string;
  keys: Key[];
  regexp: ExpressRegex;
  method: string;
}

interface ExpressRegex extends RegExp {
  fast_slash: boolean;
  fast_star: boolean;
}

interface RouteMetaData {
  path: string;
  pathParams: Parameter[];
  method: string;
  metadata?: unknown[];
}

interface Parameter {
  in: string;
  name: string;
  required: boolean;
  [key: string]: any;
}

export interface Key {
  name: string;
  optional: boolean;
  offset: number;
}

// Fork of express-route-parser
class ExpressPathParser {
  #appPaths: RouteMetaData[];

  getPaths() {
    return this.#appPaths;
  }

  constructor(app: Application) {
    this.#appPaths = [];
    const router: Router = app._router;
    if (router) {
      for (const layer of router.stack) {
        this.traverse('', layer as unknown as Layer, []);
      }
    }
  }

  traverse = (
    path: string,
    layer: Layer,
    keys: Key[],
  ): RouteMetaData | undefined => {
    keys = [...keys, ...layer.keys];
    if (layer.name === 'router' && layer.handle) {
      for (const l of layer.handle.stack) {
        this.traverse(
          `${path || ''}/${pathRegexParser(layer.regexp, layer.keys)}`,
          l as unknown as Layer,
          keys,
        );
      }
    }
    if (!layer.route || !layer.route.stack.length) {
      return;
    }
    this.#appPaths.push(...this.parseRouteLayer(layer, keys, path));
  };

  parseRouteLayer = (
    layer: Layer,
    keys: Key[],
    basePath: string,
  ): RouteMetaData[] => {
    const pathParams: Parameter[] = keys.map((key) => {
      return { name: key.name, in: 'path', required: !key.optional };
    });

    const path = (basePath + layer.route.path).replace(/\/{2,}/gi, '/');
    const stackByMethod = new Map<string, Layer[]>();

    for (const element of layer.route.stack) {
      const method = element.method ?? 'all';
      let methodStack = stackByMethod.get(method);
      if (!methodStack) {
        methodStack = [];
        stackByMethod.set(method, methodStack);
      }
      methodStack.push(element);
    }

    return Array.from(stackByMethod.entries()).map(([method, stack]) => {
      const filtered = stack.filter(
        (element) => (element?.handle as Route)?.metadata,
      );

      if (filtered.length === 0) {
        return { path, pathParams, method };
      }

      return {
        path,
        pathParams,
        method,
        metadata: filtered.map((f) => (f.handle as Route).metadata),
      };
    });
  };
}

const pathRegexParser = (
  layerRegexPath: ExpressRegex | string,
  keys: Key[],
): string => {
  /* v8 ignore next -- @preserve */
  if (typeof layerRegexPath === 'string') {
    return layerRegexPath;
  }
  if (layerRegexPath.fast_slash) {
    return '';
  }
  /* v8 ignore next -- @preserve */
  if (layerRegexPath.fast_star) {
    return '*';
  }
  const mappedPath = mapKeysToPath(layerRegexPath, keys);
  const match = layerRegexPath
    .toString()
    .replace('\\/?', '')
    .replace('(?=\\/|$)', '$')
    .match(
      /^\/\^((?:\\[.*+?^${}()|[\]\\/]|[^.*+?^${}()|[\]\\/])*)\$\//,
    ) as string[];

  if (match) {
    return match[1].replace(/\\(.)/g, '$1').slice(1);
  }
  /* v8 ignore next -- @preserve */
  if (mappedPath) {
    return mappedPath.slice(1);
  }
  /* v8 ignore next -- @preserve */
  return layerRegexPath.toString();
};

const mapKeysToPath = (layerRegexPath: ExpressRegex, keys: Key[]): string => {
  if (!keys || keys.length === 0) {
    return '';
  }
  let convertedSubPath = layerRegexPath.toString();
  for (const key of keys) {
    if (key.optional) {
      convertedSubPath = convertedSubPath.replace(
        '(?:\\/([^\\/]+?))?\\',
        `/:${key.name}?`,
      );
    } else {
      convertedSubPath = convertedSubPath.replace(
        '(?:([^\\/]+?))',
        `:${key.name}`,
      );
    }
  }
  return convertedSubPath
    .replace('/?(?=\\/|$)/i', '')
    .replace('/^', '')
    .replace(/\\/gi, '')
    .replace(/\/{2,}/gi, '/');
};

export function extractTagsFromPath(path: string): string[] {
  const segments = path
    .replace(/^\/api(\/v\d+)?\//, '') // Remove /api, /api/v1, /api/v2, etc.
    .split('/')
    .filter(Boolean);

  if (segments.length === 0) {
    return ['Default'];
  }

  // Use the first segment as the primary tag
  const primaryTag = segments[0].charAt(0).toUpperCase() + segments[0].slice(1);
  return [primaryTag];
}

const toPascalCase = (value: string, { keepCase = false } = {}) =>
  value
    .split(/[^a-zA-Z0-9]+/) // Split on /, -, _, . and other punctuation
    .filter(Boolean)
    .map(
      (word) =>
        word.charAt(0).toUpperCase() +
        (keepCase ? word.slice(1) : word.slice(1).toLowerCase()),
    )
    .join('');

export function convertPathToOperationId(
  method: string,
  path: string,
  { includeVersion = false }: { includeVersion?: boolean } = {},
) {
  const camelizedPath = path
    .replace(includeVersion ? /^\/api\// : /^\/api(\/v\d+)?\//, '') // Remove /api, /api/v1, /api/v2, etc. prefixes
    .split(/(\{[^}]*\})/) // Split into static parts and {param} parts
    .map((part) =>
      // Encode parameters as "By<Name>" so /users/{id} and /users/id differ
      part.startsWith('{')
        ? `By${toPascalCase(part.slice(1, -1), { keepCase: true })}`
        : toPascalCase(part),
    )
    .join('');

  return `${method.toLowerCase()}${camelizedPath}`;
}

// OpenAPI requires unique operationIds. When two operations get the same id,
// the first one keeps it and later ones fall back to an id that keeps the
// version prefix (getV2Users), and then to a number suffix (getUsers2).
const createOperationIdGenerator = () => {
  const operationIds = new Map<string, string>();
  const usedOperationIds = new Set<string>();

  return (method: string, path: string) => {
    const key = `${method.toLowerCase()} ${path}`;
    const existing = operationIds.get(key);
    if (existing) {
      return existing;
    }

    const versioned = convertPathToOperationId(method, path, {
      includeVersion: true,
    });
    let operationId = [convertPathToOperationId(method, path), versioned].find(
      (candidate) => !usedOperationIds.has(candidate),
    );
    for (let suffix = 2; !operationId; suffix++) {
      const candidate = `${versioned}${suffix}`;
      if (!usedOperationIds.has(candidate)) {
        operationId = candidate;
      }
    }

    operationIds.set(key, operationId);
    usedOperationIds.add(operationId);
    return operationId;
  };
};

interface OpenAPISchema {
  type?: string;
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
}

interface OpenAPIPathVariant {
  path: string;
  parameterNames: Set<string>;
}

const expressPathParameterPattern =
  /([/.])?:([A-Za-z0-9_]+)(?:\((?:\\.|[^)])*\))?(\?)?/g;

const expandOpenAPIPaths = (path: string): OpenAPIPathVariant[] => {
  let variants: OpenAPIPathVariant[] = [
    { path: '', parameterNames: new Set() },
  ];
  let previousIndex = 0;

  for (const match of path.matchAll(expressPathParameterPattern)) {
    const [token, prefix = '', name, optional] = match;
    const literal = path.slice(previousIndex, match.index);

    variants = variants.flatMap((variant) => {
      const basePath = variant.path + literal;
      if (optional) {
        return [
          { path: basePath, parameterNames: new Set(variant.parameterNames) },
          {
            path: `${basePath}${prefix}{${name}}`,
            parameterNames: new Set([...variant.parameterNames, name]),
          },
        ];
      }

      return [
        {
          path: `${basePath}${prefix}{${name}}`,
          parameterNames: new Set([...variant.parameterNames, name]),
        },
      ];
    });
    previousIndex = match.index + token.length;
  }

  const suffix = path.slice(previousIndex);
  return variants.map((variant) => ({
    ...variant,
    path: variant.path + suffix,
  }));
};

const OPENAPI_METHODS = new Set([
  'get',
  'put',
  'post',
  'delete',
  'options',
  'head',
  'patch',
  'trace',
]);

export function toOpenAPISpec(
  app: Application,
  info: {
    title: string;
    version: string;
    description?: string;
  } = {
    title: 'API Documentation',
    version: '1.0.0',
  },
) {
  const routes = parseRoutes(app);
  const paths: Record<string, any> = {};

  const allTags = new Set<string>();
  const getOperationId = createOperationIdGenerator();

  for (const routeInfo of routes) {
    const { method, path, params, query, body, response, successStatus } =
      routeInfo as any;

    if (
      !path.startsWith('/api/') ||
      !OPENAPI_METHODS.has(method.toLowerCase())
    ) {
      continue;
    }

    const tags = extractTagsFromPath(path);
    for (const tag of tags) {
      allTags.add(tag);
    }

    const pathVariants = expandOpenAPIPaths(path);

    const queryParameters: any[] = [];

    // Add query parameters
    if (query && typeof query === 'object' && 'properties' in query) {
      const querySchema = query as OpenAPISchema;
      /* v8 ignore next -- @preserve */
      const properties = querySchema.properties || {};
      /* v8 ignore next -- @preserve */
      queryParameters.push(
        ...Object.keys(properties).map((name) => ({
          name,
          in: 'query',
          required:
            Array.isArray(querySchema.required) &&
            querySchema.required.includes(name),
          schema: properties[name],
        })),
      );
    }

    for (const pathVariant of pathVariants) {
      /* v8 ignore next -- @preserve */
      if (!paths[pathVariant.path]) {
        paths[pathVariant.path] = {};
      }

      const pathParameters = params
        ? Object.keys(params.properties)
            .filter((name) => pathVariant.parameterNames.has(name))
            .map((name) => ({
              name,
              in: 'path',
              required: true,
              schema: params.properties[name],
            }))
        : [];

      paths[pathVariant.path][method.toLowerCase()] = {
        operationId: getOperationId(method, pathVariant.path),
        tags,
        parameters: [...pathParameters, ...queryParameters],
        ...(body && {
          requestBody: {
            content: {
              'application/json': {
                schema: body,
              },
            },
          },
        }),
        responses: {
          ...(() => {
            const code = String(successStatus ?? 200);
            if (response) {
              return {
                [code]: {
                  description: 'Successful response',
                  content: {
                    'application/json': {
                      schema: response,
                    },
                  },
                },
              } as Record<string, any>;
            }
            return {
              [code]: {
                description: 'Successful response',
              },
            } as Record<string, any>;
          })(),
          '400': {
            description: 'Bad Request',
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  properties: {
                    type: { type: 'string' },
                    title: { type: 'string' },
                    detail: { type: 'string' },
                    status: { type: 'number' },
                  },
                  required: ['type', 'title', 'status'],
                },
              },
            },
          },
        },
      };
    }
  }

  return {
    openapi: '3.1.0',
    info: {
      title: info.title,
      version: info.version,
      ...(info.description && { description: info.description }),
    },
    tags: Array.from(allTags).map((tag) => ({ name: tag })),
    paths,
  };
}
