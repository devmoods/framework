import { type Express, type RequestHandler } from 'express';
import { parseExpressApp } from 'express-route-parser';

import { route } from './middleware.js';

export function createDocsRouter(
  app: Express,
  extras: Record<string, any> = {},
): RequestHandler {
  return route(async () => {
    return {
      ...extras,
      routes: parseExpressApp(app),
    };
  });
}
