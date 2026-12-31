import * as querystring from 'node:querystring';

import type * as Sentry from '@sentry/node';

export type StreamedSpan = Parameters<
  NonNullable<Sentry.NodeOptions['beforeSendSpan']>
>[0];

export type StaticSpan = Parameters<
  Parameters<typeof Sentry.withStaticSpan>[0]
>[0];

export type TransactionEvent = Parameters<
  // oxlint-disable-next-line typescript/no-deprecated -- supported for traceLifecycle: 'static'
  NonNullable<Sentry.NodeOptions['beforeSendTransaction']>
>[0];

const REDACTED = '[redacted]';

/**
 * Tokens from `auth.createTemporaryToken()` in `@devmoods/express-extras`.
 * They are base64url-encoded JSON and all start with `{"payload":{`.
 */
const TEMPORARY_TOKEN = new RegExp(
  `${Buffer.from('{"payload":{').toString('base64url')}[\\w-]*`,
  'g',
);

/**
 * Query params whose values can hold login or OAuth secrets, matching
 * `DEFAULT_REDACTED_QUERY_PARAMS` in `@devmoods/express-extras`.
 */
const REDACTED_QUERY_PARAMS: ReadonlySet<string> = new Set([
  'code',
  'state',
  'token',
  'access_token',
  'id_token',
  'refresh_token',
]);

// Check names up to the first '=' of each param. Leave percent escapes and
// non-ASCII names to the decoder and toLowerCase() below.
const checkedNames = [...REDACTED_QUERY_PARAMS, 'next'].join('|');
const NEEDS_QUERY_PARSING = new RegExp(
  `(?:^|&)(?:[^&=]*[%\u0080-\uffff]|(?:${checkedNames})=)`,
  'i',
);

/** Span attributes whose string (or string[]) value can be a URL. */
const URL_SPAN_ATTRIBUTES: ReadonlySet<string> = new Set([
  'url.full',
  'http.url',
  'http.target',
  'http.request.header.referer',
  'http.response.header.location',
  'sentry.segment.name',
]);

export function hideTemporaryTokens(text: string): string {
  return text.replace(TEMPORARY_TOKEN, REDACTED);
}

/**
 * Redacts sensitive query params (including inside a `next` param) and
 * temporary tokens in a raw query string, with or without a leading `?`.
 */
export function redactQueryString(query: string, isNext = false): string {
  const hasLeadingQuestion = query.startsWith('?');
  const body = hasLeadingQuestion ? query.slice(1) : query;
  if (!NEEDS_QUERY_PARSING.test(body)) {
    // A base64url token cannot cross an '&' or '='.
    return hideTemporaryTokens(query);
  }

  const redacted = body
    .split('&')
    .map((param) => {
      const eqIndex = param.indexOf('=');
      if (eqIndex === -1) {
        return hideTemporaryTokens(param);
      }

      const name = param.slice(0, eqIndex);
      // Decoded like the query parser does, so `%63ode` is `code` too.
      const decoded = querystring
        .unescape(name.replaceAll('+', ' '))
        .toLowerCase();
      if (REDACTED_QUERY_PARAMS.has(decoded)) {
        return `${name}=${REDACTED}`;
      }

      const rawValue = param.slice(eqIndex + 1);
      if (decoded === 'next' && !isNext) {
        const value = querystring.unescape(rawValue);
        const shown = redactUrl(value, true);
        if (shown !== value) {
          return `${name}=${encodeURIComponent(shown)}`;
        }
      }

      return `${hideTemporaryTokens(name)}=${hideTemporaryTokens(rawValue)}`;
    })
    .join('&');

  return hasLeadingQuestion ? `?${redacted}` : redacted;
}

/**
 * Redacts temporary tokens and sensitive query params in a URL or path.
 */
export function redactUrl(url: string, isNext = false): string {
  const qIndex = url.indexOf('?');
  if (qIndex === -1) {
    return hideTemporaryTokens(url);
  }

  const hashIndex = url.indexOf('#', qIndex);
  const beforeQuery = hideTemporaryTokens(url.slice(0, qIndex));
  const query =
    hashIndex === -1 ? url.slice(qIndex + 1) : url.slice(qIndex + 1, hashIndex);
  const hash =
    hashIndex === -1 ? '' : hideTemporaryTokens(url.slice(hashIndex));

  return `${beforeQuery}?${redactQueryString(query, isNext)}${hash}`;
}

function scrubQueryParamValue(name: string, value: string): string {
  const lower = querystring.unescape(name.replaceAll('+', ' ')).toLowerCase();
  if (REDACTED_QUERY_PARAMS.has(lower)) {
    return REDACTED;
  }
  if (lower === 'next') {
    return redactUrl(value, true);
  }
  return hideTemporaryTokens(value);
}

function scrubStringOrArray(
  value: unknown,
  scrub: (text: string) => string,
): unknown {
  if (typeof value === 'string') {
    return scrub(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => (typeof item === 'string' ? scrub(item) : item));
  }
  return value;
}

function scrubRequest(request: Sentry.RequestEventData) {
  if (typeof request.url === 'string') {
    request.url = redactUrl(request.url);
  }

  if (typeof request.query_string === 'string') {
    request.query_string = redactQueryString(request.query_string);
  } else if (Array.isArray(request.query_string)) {
    request.query_string = request.query_string.map(
      ([name, value]): [string, string] => [
        hideTemporaryTokens(name),
        scrubQueryParamValue(name, value),
      ],
    );
  } else if (request.query_string && typeof request.query_string === 'object') {
    const scrubbed: Record<string, string> = {};

    for (const [name, value] of Object.entries(request.query_string)) {
      scrubbed[hideTemporaryTokens(name)] = scrubStringOrArray(value, (text) =>
        scrubQueryParamValue(name, text),
      ) as string;
    }
    request.query_string = scrubbed;
  }

  if (request.headers) {
    for (const [name, value] of Object.entries(request.headers)) {
      const lower = name.toLowerCase();
      request.headers[name] = scrubStringOrArray(
        value,
        lower === 'referer' || lower === 'location'
          ? redactUrl
          : hideTemporaryTokens,
      ) as string;
    }
  }
}

function scrubAttributes(attributes: Record<string, unknown>) {
  for (const key of Object.keys(attributes)) {
    const lower = key.toLowerCase();
    if (URL_SPAN_ATTRIBUTES.has(lower)) {
      attributes[key] = scrubStringOrArray(attributes[key], redactUrl);
    } else if (lower === 'url.query') {
      attributes[key] = scrubStringOrArray(attributes[key], redactQueryString);
    } else if (
      lower === 'url.path' ||
      lower === 'url.fragment' ||
      lower === 'http.route' ||
      lower.startsWith('http.request.header.') ||
      lower.startsWith('http.response.header.')
    ) {
      attributes[key] = scrubStringOrArray(
        attributes[key],
        hideTemporaryTokens,
      );
    }
  }
}

export function scrubBreadcrumb(
  breadcrumb: Sentry.Breadcrumb,
): Sentry.Breadcrumb {
  if (typeof breadcrumb.message === 'string') {
    breadcrumb.message = hideTemporaryTokens(breadcrumb.message);
  }

  // Copied: `data` can be an object the app still uses.
  const data = breadcrumb.data && { ...breadcrumb.data };
  if (data) {
    breadcrumb.data = data;
    for (const key of ['url', 'from', 'to'] as const) {
      if (typeof data[key] === 'string') {
        data[key] = redactUrl(data[key]);
      }
    }
    if (typeof data['url.query'] === 'string') {
      data['url.query'] = redactQueryString(data['url.query']);
    }
    if (typeof data['url.fragment'] === 'string') {
      data['url.fragment'] = hideTemporaryTokens(data['url.fragment']);
    }
    if (Array.isArray(data.arguments)) {
      data.arguments = scrubStringOrArray(data.arguments, hideTemporaryTokens);
    }
  }

  return breadcrumb;
}

export function scrubStreamedSpan(span: StreamedSpan): StreamedSpan {
  span.name = redactUrl(span.name);
  scrubAttributes(span.attributes);
  return span;
}

export function scrubStaticSpan(span: StaticSpan): StaticSpan {
  if (typeof span.description === 'string') {
    span.description = redactUrl(span.description);
  }
  scrubAttributes(span.data);
  return span;
}

export function scrubEvent<T extends Sentry.Event>(event: T): T {
  if (typeof event.transaction === 'string') {
    event.transaction = redactUrl(event.transaction);
  }
  if (event.request) {
    scrubRequest(event.request);
  }
  if (event.breadcrumbs) {
    for (const breadcrumb of event.breadcrumbs) {
      scrubBreadcrumb(breadcrumb);
    }
  }
  const traceData = event.contexts?.trace?.data;
  if (traceData && typeof traceData === 'object') {
    scrubAttributes(traceData);
  }
  return event;
}

export function scrubTransaction(event: TransactionEvent): TransactionEvent {
  scrubEvent(event);
  if (event.spans) {
    for (const span of event.spans) {
      scrubStaticSpan(span);
    }
  }
  return event;
}
