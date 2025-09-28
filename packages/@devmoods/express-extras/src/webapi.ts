import { type Request as ExpressRequest } from 'express';

import { BadRequest } from './errors.js';

export function createFetchHeaders(
  requestHeaders: ExpressRequest['headers'],
): Headers {
  const headers = new Headers();

  for (const [key, values] of Object.entries(requestHeaders)) {
    if (values) {
      /* c8 ignore next 4 */
      if (Array.isArray(values)) {
        for (const value of values) {
          headers.append(key, value);
        }
      } else {
        headers.set(key, values);
      }
    }
  }

  return headers;
}

export function createFetchRequest(req: ExpressRequest): Request {
  try {
    const origin = `${req.protocol}://${req.get('host')}`;
    // Note: This had to take originalUrl into account for presumably vite's proxying
    /* c8 ignore next 1 */
    const url = new URL(req.originalUrl || req.url, origin);

    const controller = new AbortController();

    /* c8 ignore next 3 */
    req.on('close', () => {
      controller.abort();
    });

    const init: RequestInit = {
      method: req.method,
      headers: createFetchHeaders(req.headers),
      signal: controller.signal,
    };

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      init.body = req.body;
    }

    return new Request(url.href, init);
    /* c8 ignore next 7 */
  } catch (error) {
    if (error instanceof TypeError) {
      throw BadRequest('Invalid request');
    }
    throw error;
  }
}
