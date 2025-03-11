import { type Express, type RequestHandler, type Router } from 'express';

import { route } from './middleware.js';

export function createDocsRouter(
  app: Express,
  extras: Record<string, any> = {},
): RequestHandler {
  return route(async () => {
    return {
      ...extras,
      routes: parseRoutes(app),
    };
  });
}

export function parseRoutes(app: Express) {
  return new ExpressPathParser(app).getPaths().map((routeMetadata) => {
    const { method, path, pathParams, metadata } = routeMetadata;
    return {
      method: method.toLocaleUpperCase(),
      path,
      params: buildPathParamsSchema(pathParams),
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
    };
  });
}

const buildPathParamsSchema = (pathParams: Parameter[]) => {
  const required: string[] = [];
  const params: string[] = [];

  for (const param of pathParams) {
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
    properties: Object.fromEntries(params.map((p) => [p, { type: 'string' }])),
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
  private readonly _appPaths: RouteMetaData[];

  getPaths() {
    return this._appPaths;
  }

  constructor(app: Express) {
    this._appPaths = [];
    const router: Router = app._router;
    if (router) {
      for (const layer of router.stack) {
        this.traverse('', layer as unknown as Layer, []);
      }
    }
  }

  private traverse = (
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
    this._appPaths.push(this.parseRouteLayer(layer, keys, path));
  };

  private parseRouteLayer = (
    layer: Layer,
    keys: Key[],
    basePath: string,
  ): RouteMetaData => {
    const lastRequestHandler = layer.route.stack[layer.route.stack.length - 1];

    const pathParams: Parameter[] = keys.map((key) => {
      return { name: key.name, in: 'path', required: !key.optional };
    });

    const filtered = layer.route.stack.filter(
      (element) => (element?.handle as Route)?.metadata,
    );

    const path = (basePath + layer.route.path).replace(/\/{2,}/gi, '/');

    if (filtered.length === 0) {
      return { path, pathParams, method: lastRequestHandler.method };
    }

    return {
      path,
      pathParams,
      method: lastRequestHandler.method,
      metadata: filtered.map((f) => (f.handle as Route).metadata),
    };
  };
}

const pathRegexParser = (
  layerRegexPath: ExpressRegex | string,
  keys: Key[],
): string => {
  if (typeof layerRegexPath === 'string') {
    return layerRegexPath;
  }
  if (layerRegexPath.fast_slash) {
    return '';
  }
  if (layerRegexPath.fast_star) {
    return '*';
  }
  let mappedPath = '';
  if (keys && keys.length) {
    mappedPath = mapKeysToPath(layerRegexPath, keys);
  }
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
  if (mappedPath) {
    return mappedPath.slice(1);
  }
  return layerRegexPath.toString();
};

const mapKeysToPath = (layerRegexPath: ExpressRegex, keys: Key[]): string => {
  if (!keys || keys.length === 0) {
    throw Error('must include atleast one key to map');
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
