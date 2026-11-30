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

  const cookieJar = new tough.CookieJar();

  const fetch = createFetch({
    getRootUrl: () => `http://localhost:${address.port}`,
    redirect: 'manual',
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
    patch,
    delete: delete_,
    close,
    [Symbol.asyncDispose]: async () => {
      await close();
    },
  };
}
