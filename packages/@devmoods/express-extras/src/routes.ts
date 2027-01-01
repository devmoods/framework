import { parsePath, type PathToken } from './http/path.js';
import { route } from './middleware.js';
import { getRoutes, type TypedRouter } from './router.js';

/**
 * Where the routes are: an app or typed router (paths are relative to it).
 */
export type RouteSource = TypedRouter;

export interface OpenAPISpecOptions {
  /**
   * Only routes with paths that start with this are in the spec. Pass `'/'`
   * for all routes.
   *
   * Defaults to `'/api/'`.
   */
  pathPrefix?: string;
}

export function createDocsRouter(
  source: RouteSource,
  extras: Record<string, any> = {},
  options: OpenAPISpecOptions = {},
) {
  const { title, version, description, components, ...rest } = extras;
  return route(async () => {
    const spec = toOpenAPISpec(
      source,
      {
        title: title || 'API Documentation',
        version: version || '1.0.0',
        description,
      },
      options,
    );

    return {
      ...rest,
      ...spec,
      components: {
        ...components,
        // The app can have its own `Problem`
        schemas: { ...spec.components.schemas, ...components?.schemas },
      },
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

const getPathParams = (tokens: PathToken[], required = true): PathParam[] =>
  tokens.flatMap((token) =>
    token.type === 'param' || token.type === 'wildcard'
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
        token.type === 'param' || token.type === 'wildcard'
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

const fieldMessages = {
  type: 'object',
  description: 'The messages for each field',
  additionalProperties: { type: 'array', items: { type: 'string' } },
};

/** What `errorHandler()` answers, see `mapToProblem()`. */
const problemSchema = {
  type: 'object',
  description: 'The body of an error (RFC 7807)',
  properties: {
    type: { type: 'string' },
    title: { type: 'string' },
    detail: { type: 'string' },
    status: { type: 'integer' },
    reason: {
      description:
        'Why the request is not valid: a message, or the messages from the validation of the body, query and params',
      anyOf: [
        { type: 'string' },
        {
          type: 'object',
          properties: {
            body: fieldMessages,
            query: fieldMessages,
            params: fieldMessages,
          },
          // `BadRequest()` takes any object
          additionalProperties: true,
        },
      ],
    },
  },
  required: ['type', 'title', 'detail', 'status'],
  // The payload of `makeError()`, like `code` from the CSRF check
  additionalProperties: true,
};

const problemResponse = (description: string) => ({
  description,
  content: {
    'application/json': { schema: { $ref: '#/components/schemas/Problem' } },
  },
});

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
  { pathPrefix = '/api/' }: OpenAPISpecOptions = {},
) {
  const routes = parseRoutes(source);
  const paths: Record<string, any> = {};

  const allTags = new Set<string>();
  const getOperationId = createOperationIdGenerator();

  for (const routeInfo of routes) {
    const { method, path, params, query, body, response, successStatus } =
      routeInfo as any;

    if (
      !path.startsWith(pathPrefix) ||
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
          '400': problemResponse('Bad Request'),
          // Not `default`: that would say that a redirect has this body too
          '4XX': problemResponse('Client Error'),
          '5XX': problemResponse('Server Error'),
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
    components: { schemas: { Problem: problemSchema } },
  };
}
