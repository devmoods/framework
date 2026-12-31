/**
 * Helpers for the browser: no Node.js modules, so client code can import
 * them. `@devmoods/express-extras/client`.
 */

import { HttpError } from '@devmoods/fetch';

export { getSafeNext } from './auth/next.js';

/** The methods `csrf()` does not check, like on the server. */
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);

export type CsrfFetchOptions = (
  | {
      /**
       * A URL that answers `{ token: string }`, like a route that calls
       * `generateCsrfToken()`. The token is fetched before the first
       * change and kept. A failed request for it throws `HttpError` from
       * the `@devmoods/fetch` of express-extras, and the next change tries
       * again. When `csrf()` answers a change with a 403 for the token (the
       * cookie of the token can be gone), a new token is fetched and the
       * change sent once more. Other 403s are given as they are.
       */
      url: string;
      token?: never;
    }
  | {
      /**
       * Gives the token, for example from a `<meta>` tag that the server
       * put in the page. A 403 is not tried again: the page has no other
       * token.
       */
      token: () => string | Promise<string>;
      url?: never;
    }
) & {
  /** The `fetch` to send with. Default: the global `fetch`. */
  fetch?: typeof globalThis.fetch;
};

/**
 * A 403 from `csrf()` for a missing or bad token: its problem has
 * `code: 'csrf_token'`. Other 403s come from the app, and a new token does
 * not help.
 */
async function isTokenError(response: Response) {
  if (response.status !== 403) {
    return false;
  }
  const problem: unknown = await response
    .clone()
    .json()
    .catch(() => undefined);
  return (problem as { code?: unknown } | null)?.code === 'csrf_token';
}

/**
 * A `fetch` that adds the `X-CSRF-Token` header to changes (all methods but
 * `GET`, `HEAD` and `OPTIONS`). Give it to `createFetch()` from
 * `@devmoods/fetch`, or to another client, as its `fetch`.
 */
export function createCsrfFetch(
  options: CsrfFetchOptions,
): typeof globalThis.fetch & {
  /** Start the shared token request early. Does nothing with a token callback. */
  preloadToken(): Promise<void>;
} {
  const send: typeof globalThis.fetch = (input, init) =>
    (options.fetch ?? globalThis.fetch)(input, init);

  // Kept between calls. Set back when it fails (offline, for example), so
  // the next change tries again.
  let pending: Promise<string> | undefined;

  function fetchToken(url: string) {
    const token = send(url, { headers: { Accept: 'application/json' } })
      .then(async (response) => {
        if (!response.ok) {
          throw new HttpError(response);
        }
        const body = (await response.json()) as { token?: unknown } | null;
        if (typeof body?.token !== 'string') {
          throw new Error(`Could not get a CSRF token from ${url}: no token`);
        }
        return body.token;
      })
      .catch((error: unknown) => {
        // Nothing else sets it while this request runs, so it is this one
        pending = undefined;
        throw error;
      });
    return token;
  }

  function getToken(url: string) {
    pending ??= fetchToken(url);
    return pending;
  }

  async function sendWithToken(
    request: Request,
    token: string | Promise<string>,
  ) {
    request.headers.set('X-CSRF-Token', await token);
    return send(request);
  }

  const csrfFetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (safeMethods.has(request.method)) {
      return send(request);
    }

    if (options.url === undefined) {
      const token = options.token();
      // A stream in init.body still belongs to the caller. Transfer it
      // before waiting for the token, just as we did for a Request input.
      return sendWithToken(
        init && request.body ? new Request(request) : request,
        token,
      );
    }

    // Keep the original body for the one possible retry.
    const used = getToken(options.url);
    const response = await sendWithToken(request.clone(), used);
    if (!(await isTokenError(response))) {
      return response;
    }
    // Only forget the token the change was sent with: another change can
    // have got a new one already.
    if (pending === used) {
      pending = undefined;
    }
    return sendWithToken(request, getToken(options.url));
  };

  return Object.assign(csrfFetch, {
    async preloadToken() {
      if (options.url !== undefined) {
        await getToken(options.url);
      }
    },
  });
}

/**
 * The body of an error response from `errorHandler()`: RFC 7807 problem
 * details. `reason` is the payload of `BadRequest()`: a message, or the
 * messages by field from the validation of the request.
 */
export interface Problem {
  type?: string;
  title?: string;
  status?: number;
  detail?: string;
  reason?: unknown;
}

/** The first message in the validation errors: strings in arrays. */
function firstMessage(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    return value.find(
      (item): item is string => typeof item === 'string' && item !== '',
    );
  }
  if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) {
      const message = firstMessage(item);
      if (message) {
        return message;
      }
    }
  }
  return undefined;
}

/**
 * A message for the user from a problem: the `reason` when it is a
 * message, else the first validation message in it, else the `detail`.
 * `undefined` when it has none of them, or is no problem at all (a body
 * that is not JSON, for example), so the app can use its own.
 *
 * ```ts
 * getProblemMessage(error.response.jsonData) ?? 'Something went wrong'
 * ```
 */
export function getProblemMessage(problem: unknown): string | undefined {
  if (typeof problem !== 'object' || problem === null) {
    return undefined;
  }
  const { reason, detail } = problem as Problem;
  return (
    (typeof reason === 'string' && reason) ||
    firstMessage(reason) ||
    (typeof detail === 'string' && detail) ||
    undefined
  );
}

/**
 * Whether the browser can add and use passkeys. `false` in old browsers, and
 * on a page without HTTPS that is not on `localhost`.
 */
export function supportsPasskeys(): boolean {
  return (
    typeof PublicKeyCredential === 'function' &&
    typeof PublicKeyCredential.parseCreationOptionsFromJSON === 'function' &&
    typeof PublicKeyCredential.parseRequestOptionsFromJSON === 'function'
  );
}

/**
 * Asks the user to add a passkey. Takes the answer of
 * `POST /passkey/register-options`, and gives the body for
 * `POST /passkey/register`.
 *
 * Rejects with a `DOMException`: `NotAllowedError` when the user says no or
 * waits too long, `InvalidStateError` when the device has a passkey of the
 * user already, `ConstraintError` when it can not save one or has no PIN,
 * fingerprint or face to check.
 */
export async function createPasskey(
  options: PublicKeyCredentialCreationOptionsJSON,
): Promise<RegistrationResponseJSON> {
  const credential = await navigator.credentials.create({
    publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options),
  });
  return (
    credential as PublicKeyCredential
  ).toJSON() as RegistrationResponseJSON;
}

/**
 * Asks the user for a passkey. Takes the answer of
 * `POST /passkey/login-options`, and gives the body for
 * `POST /passkey/login`.
 *
 * Rejects with a `DOMException`: `NotAllowedError` when the user says no,
 * waits too long or has no passkey here. The browser does not say which.
 */
export async function getPasskey(
  options: PublicKeyCredentialRequestOptionsJSON,
): Promise<AuthenticationResponseJSON> {
  const credential = await navigator.credentials.get({
    publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options),
  });
  return (
    credential as PublicKeyCredential
  ).toJSON() as AuthenticationResponseJSON;
}
