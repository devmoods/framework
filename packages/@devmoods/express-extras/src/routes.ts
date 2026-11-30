import { type Application } from 'express';

import { route } from './middleware.js';
import { getRoutes, type TypedRouter } from './router.js';

/**
 * Where the routes are: an app with typed routers mounted with mount(), or
 * one typed router (paths are then relative to it).
 */
export type RouteSource = Application | TypedRouter;

export function createDocsRouter(
  source: RouteSource,
  extras: Record<string, any> = {},
) {
  const { title, version, description, ...rest } = extras;
  return route(async () => {
    return {
      ...rest,
      ...toOpenAPISpec(source, {
        title: title || 'API Documentation',
        version: version || '1.0.0',
        description,
      }),
    };
  });
}

export function parseRoutes(source: RouteSource) {
  return getRoutes(source).map(({ method, path, metadata }) => ({
    method: method.toUpperCase(),
    path,
    params: buildPathParamsSchema(
      getPathParams(parsePath(path)),
      metadata.paramsSchema,
    ),
    query: metadata.querySchema ?? null,
    body: metadata.bodySchema ?? null,
    response: metadata.responseSchema ?? null,
    successStatus: metadata.successStatus ?? null,
  }));
}

interface PathParam {
  name: string;
  required: boolean;
}

type PathToken =
  | { type: 'text'; value: string }
  | { type: 'param'; name: string }
  | { type: 'group'; tokens: PathToken[] };

// :name, :"name" and the *name wildcard of Express 5.
const paramNamePattern = /[:*](?:"([^"]*)"|([\w$]+))/y;

/**
 * Reads the params and optional parts of a path, in the syntax of both
 * Express 4 (:name? and :name(regex)) and Express 5 ({/:name}, *name and
 * :"name"). Optional parts are groups.
 */
function parsePath(path: string): PathToken[] {
  let index = 0;

  const parse = (inGroup: boolean): PathToken[] => {
    const tokens: PathToken[] = [];
    let text = '';
    const flush = () => {
      if (text) {
        tokens.push({ type: 'text', value: text });
        text = '';
      }
    };

    while (index < path.length) {
      const char = path[index];
      if (char === '\\') {
        text += path.slice(index + 1, index + 2);
        index += 2;
        continue;
      }
      if (char === '{') {
        index++;
        flush();
        tokens.push({ type: 'group', tokens: parse(true) });
        continue;
      }
      if (char === '}' && inGroup) {
        index++;
        break;
      }
      paramNamePattern.lastIndex = index;
      const match = paramNamePattern.exec(path);
      if (!match) {
        text += char;
        index++;
        continue;
      }
      index = paramNamePattern.lastIndex;
      const param: PathToken = { type: 'param', name: match[1] ?? match[2] };
      if (char === ':' && path[index] === '(') {
        // The (regex) of Express 4, up to the first ) that is not escaped.
        const end = /(?:\\.|[^)])*\)?/y;
        end.lastIndex = index + 1;
        end.exec(path);
        index = end.lastIndex;
      }
      if (char === ':' && path[index] === '?') {
        // :name? of Express 4. The / or . in front is optional too.
        index++;
        const prefix = /[/.]$/.test(text) ? text.slice(-1) : '';
        text = text.slice(0, text.length - prefix.length);
        flush();
        tokens.push({
          type: 'group',
          tokens: prefix ? [{ type: 'text', value: prefix }, param] : [param],
        });
        continue;
      }
      flush();
      tokens.push(param);
    }

    flush();
    return tokens;
  };

  return parse(false);
}

const getPathParams = (tokens: PathToken[], required = true): PathParam[] =>
  tokens.flatMap((token) =>
    token.type === 'param'
      ? [{ name: token.name, required }]
      : token.type === 'group'
        ? getPathParams(token.tokens, false)
        : [],
  );

const buildPathParamsSchema = (
  pathParams: PathParam[],
  paramsSchema: unknown,
) => {
  if (pathParams.length === 0) {
    return null;
  }
  const properties = (
    paramsSchema as { properties?: Record<string, unknown> } | undefined
  )?.properties;

  return {
    type: 'object',
    properties: Object.fromEntries(
      pathParams.map(({ name }) => [
        name,
        properties?.[name] ?? { type: 'string' },
      ]),
    ),
    required: pathParams.filter((p) => p.required).map((p) => p.name),
  };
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

// One path for each way the optional parts can be left out or not.
const expandOpenAPIPaths = (tokens: PathToken[]): OpenAPIPathVariant[] =>
  tokens.reduce<OpenAPIPathVariant[]>(
    (variants, token) => {
      if (token.type === 'group') {
        const parts = expandOpenAPIPaths(token.tokens);
        return variants.flatMap((variant) => [
          variant,
          ...parts.map((part) => ({
            path: variant.path + part.path,
            parameterNames: new Set([
              ...variant.parameterNames,
              ...part.parameterNames,
            ]),
          })),
        ]);
      }
      return variants.map((variant) =>
        token.type === 'param'
          ? {
              path: `${variant.path}{${token.name}}`,
              parameterNames: new Set([...variant.parameterNames, token.name]),
            }
          : { ...variant, path: variant.path + token.value },
      );
    },
    [{ path: '', parameterNames: new Set() }],
  );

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
  source: RouteSource,
  info: {
    title: string;
    version: string;
    description?: string;
  } = {
    title: 'API Documentation',
    version: '1.0.0',
  },
) {
  const routes = parseRoutes(source);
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

    const pathVariants = expandOpenAPIPaths(parsePath(path));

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
