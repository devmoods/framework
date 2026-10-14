const RESPONSE_BRAND = Symbol.for('@devmoods/express-extras/response');

export type ResponseHeaders = Record<string, string>;

export interface HttpResponse<TResponseBody = unknown> {
  readonly [RESPONSE_BRAND]: true;
  readonly status: number;
  readonly body?: TResponseBody;
  readonly headers?: ResponseHeaders;
}

/**
 * Value a route handler can return.
 *
 * - a response body, sent as-is (arrays are always sent as JSON arrays)
 * - a number, sent as an empty response with that status code
 * - `respond(status, body, headers)` for an explicit status and/or headers
 */
export type ResponseWrapper<TResponseBody> =
  | TResponseBody
  | TResponseBody[]
  | number
  | HttpResponse<TResponseBody>;

/**
 * Create an explicit response with a status code, an optional body and
 * optional headers.
 *
 * @example
 * route(async (req) => respond(201, await createUser(req.body)));
 */
export function respond<TResponseBody>(
  status: number,
  body?: TResponseBody,
  headers?: ResponseHeaders,
): HttpResponse<TResponseBody> {
  return { [RESPONSE_BRAND]: true, status, body, headers };
}

export function isHttpResponse(value: unknown): value is HttpResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Partial<HttpResponse>)[RESPONSE_BRAND] === true
  );
}
