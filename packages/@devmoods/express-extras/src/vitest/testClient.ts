import { type Server, createServer } from 'node:http';
import { type AddressInfo } from 'node:net';

import {
  createFetch,
  HttpError,
  type FetchClientOptions,
} from '@devmoods/fetch';
import { type Application } from 'express';
import * as tough from 'tough-cookie';

export type TestClient = Awaited<ReturnType<typeof createTestClient>>;

export async function createTestClient(
  server: Server | Application,
  options?: FetchClientOptions,
) {
  // Express app
  if ('route' in server) {
    server = createServer(server);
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
    await new Promise<void>((resolve) => {
      server.once('listening', resolve);
      server.listen(0);
    });
    started = true;
    address = server.address() as AddressInfo;
  }

  const cookieJar = new tough.CookieJar();

  const fetch = createFetch({
    getRootUrl: () => `http://localhost:${address.port}`,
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

  const delete_: typeof fetch = async (url, opt) => {
    return fetch(url, { method: 'DELETE', ...opt }).catch((e) => {
      if (e instanceof HttpError) {
        return e.response;
      }
      throw e;
    });
  };
  delete_.intercept = fetch.intercept;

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
    duplicate() {
      return createTestClient(server, options);
    },
    cookieJar,
    fetch,
    post,
    get,
    put,
    delete: delete_,
    close,
    [Symbol.asyncDispose]: async () => {
      await close();
    },
  };
}
