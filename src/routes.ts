import { type Express, type RequestHandler } from 'express';
import { parseExpressApp, type Parameter } from 'express-route-parser';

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
  return parseExpressApp(app).map((routeMetadata) => {
    const { method, path, pathParams } = routeMetadata;
    return {
      method: method.toLocaleUpperCase(),
      path,
      params: buildPathParamsSchema(pathParams),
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

  return {
    type: 'object',
    properties: Object.fromEntries(params.map((p) => [p, { type: 'string' }])),
    required,
  };
};
