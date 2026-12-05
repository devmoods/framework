import { type RequestListener, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';

import {
  createFetch,
  HttpError,
  type FetchClientOptions,
} from '@devmoods/fetch';
import { type Application } from 'express';
import * as tough from 'tough-cookie';

import { createAppFetch } from '../appFetch.js';

export type TestClient = ReturnType<typeof createClient> & {
  /** A new client for the same app or server, with its own cookie jar. */
  duplicate(): Promise<TestClient>;
};

/**
 * A client with a cookie jar for tests.
 *
 * Given an Express app, or a Hono app from `impress()` in
 * `@devmoods/express-extras/hono`, it calls the app in the same process, with
 * no port and no TCP connection. Given a `Server`, it talks HTTP to it, and
 * starts it on a free port when it is not listening.
 */
export async function createTestClient(
  server: Server | Application | { listener: RequestListener },
  options?: FetchClientOptions,
): Promise<TestClient> {
  const duplicate = () => createTestClient(server, options);

  if ('listener' in server || 'route' in server) {
    return {
      ...createClient(
        'http://localhost',
        createAppFetch('listener' in server ? server.listener : server),
        async () => {},
        options,
      ),
      duplicate,
    };
  }

  let address = server.address();

  /* v8 ignore next 5 -- @preserve */
  if (typeof address === 'string') {
    throw new Error(
      `Can't use a server listening on a UNIX domain socket: ${address}`,
    );
  }

  let started = false;
  if (address == null) {
    await new Promise<void>((resolve, reject) => {
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      server.once('listening', onListening);
      server.once('error', onError);
      server.listen(0);
    });
    started = true;
    address = server.address() as AddressInfo;
  }

  let closePromise: Promise<void> | undefined;
  const close = () => {
    if (!started) {
      return Promise.resolve();
    }

    closePromise ??= new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      });
    });
    return closePromise;
  };

  return {
    ...createClient(
      `http://localhost:${address.port}`,
      undefined,
      close,
      options,
    ),
    duplicate,
  };
}

function createClient(
  rootUrl: string,
  appFetch: typeof globalThis.fetch | undefined,
  close: () => Promise<void>,
  options: FetchClientOptions | undefined,
) {
  const cookieJar = new tough.CookieJar();

  const fetch = createFetch({
    getRootUrl: () => rootUrl,
    redirect: 'manual',
    ...(appFetch && { fetch: appFetch }),
    ...options,
  });

  fetch.intercept({
    request: async (req) => {
      const jarCookies = await cookieJar.getCookieString(req.url);
      const existing = req.headers.get('cookie');
      if (jarCookies && existing) {
        req.headers.set('cookie', `${jarCookies}; ${existing}`);
      } else if (jarCookies) {
        req.headers.set('cookie', jarCookies);
      }
    },
    response: async (response) => {
      const cookies = response.headers.getSetCookie();
      for (const cookie of cookies) {
        await cookieJar.setCookie(cookie, response.url, {
          ignoreError: false,
        });
      }
    },
  });

  const post: typeof fetch = async (url, opt) => {
    return fetch(url, { method: 'POST', ...opt }).catch((e) => {
      if (e instanceof HttpError) {
        return e.response;
      }
      throw e;
    });
  };
  post.intercept = fetch.intercept;

  const get: typeof fetch = async (url, opt) => {
    return fetch(url, { method: 'GET', ...opt }).catch((e) => {
      if (e instanceof HttpError) {
        return e.response;
      }
      throw e;
    });
  };
  get.intercept = fetch.intercept;

  const put: typeof fetch = async (url, opt) => {
    return fetch(url, { method: 'PUT', ...opt }).catch((e) => {
      if (e instanceof HttpError) {
        return e.response;
      }
      throw e;
    });
  };
  put.intercept = fetch.intercept;

  const patch: typeof fetch = async (url, opt) => {
    return fetch(url, { method: 'PATCH', ...opt }).catch((e) => {
      if (e instanceof HttpError) {
        return e.response;
      }
      throw e;
    });
  };
  patch.intercept = fetch.intercept;

  const delete_: typeof fetch = async (url, opt) => {
    return fetch(url, { method: 'DELETE', ...opt }).catch((e) => {
      if (e instanceof HttpError) {
        return e.response;
      }
      throw e;
    });
  };
  delete_.intercept = fetch.intercept;

  return {
    cookieJar,
    fetch,
    post,
    get,
    put,
    patch,
    delete: delete_,
    close,
    [Symbol.asyncDispose]: async () => {
      await close();
    },
  };
}
