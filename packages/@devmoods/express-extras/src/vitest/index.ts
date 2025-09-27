import { type Server, createServer } from 'node:http';
import { type AddressInfo } from 'node:net';

import { createFetch, type FetchClientOptions } from '@devmoods/fetch';
import { type Application } from 'express';
import request from 'supertest';
import * as tough from 'tough-cookie';
import { type TestFunction } from 'vitest';

export * from './matchers.js';

class RollbackError extends Error {}

export function createTransactionWrapper(wrapped: {
  transaction: <T>(fn: () => Promise<T> | T) => Promise<T> | T;
}) {
  const wrapTransaction = <T>(run: TestFunction<T>): TestFunction<T> => {
    return async (context) => {
      try {
        await wrapped.transaction(async () => {
          await run(context);
          throw new RollbackError();
          /* c8 ignore next 1 */
        });
      } catch (error) {
        if (error instanceof RollbackError) {
          return;
        }
        throw error;
      }
    };
  };

  return wrapTransaction;
}

export async function createTestClient(
  server: Server | Application,
  options?: FetchClientOptions,
) {
  // Express app
  if ('route' in server) {
    server = createServer(server);
  }
  const address = server.address();

  /* c8 ignore next 4 */
  if (typeof address === 'string') {
    throw new Error(
      `Can't use a server listening on a UNIX domain socket: ${address}`,
    );
  }

  let started = false;
  if (address == null) {
    await new Promise<void>((resolve) => {
      server.once('listening', resolve);
      server.listen(0);
    });
    started = true;
  }

  const agent = request.agent(server);
  if (options?.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      agent.set(key, value);
    }
  }
  const cookieJar = new tough.CookieJar();

  const fetch = createFetch({
    getRootUrl: () =>
      `http://localhost:${(server.address() as AddressInfo).port}`,
    redirect: 'manual',
    ...options,
  });

  fetch.intercept({
    request: async (req) => {
      req.headers.set('cookie', await cookieJar.getCookieString(req.url));
    },
    response: async (response) => {
      const cookies = response.headers.getSetCookie();
      await Promise.all(
        cookies.map(
          async (cookie) =>
            await cookieJar.setCookie(cookie, response.url, {
              ignoreError: false,
            }),
        ),
      );
    },
  });

  const post: typeof fetch = async (url, opt) => {
    return fetch(url, { method: 'POST', ...opt });
  };
  post.intercept = fetch.intercept;

  const get: typeof fetch = async (url, opt) => {
    return fetch(url, { method: 'GET', ...opt });
  };
  get.intercept = fetch.intercept;

  return {
    duplicate() {
      return createTestClient(server, options);
    },
    cookieJar,
    agent,
    fetch,
    post,
    get,
    [Symbol.asyncDispose]: async () => {
      if (started) {
        server.close();
      }
    },
  };
}
