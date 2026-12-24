/**
 * Where to go after a login. No Node.js modules: `client.ts` exports from here.
 */

/** Only used to parse a path. A URL on another host gets another origin. */
const SITE = 'http://site.invalid';

/** `next` is kept in a cookie by the Google login, and those end at 4096. */
const MAX_NEXT_LENGTH = 2048;

/**
 * Gives `next` when it is a path on this site, else `/`. So nobody can make a
 * login link that ends on another site. The path is encoded like the browser
 * does it, so it has no spaces, line breaks, `"`, `<` or `>`.
 */
export function getSafeNext(next: unknown): string {
  if (typeof next !== 'string' || !next.startsWith('/')) {
    return '/';
  }

  let url: URL;
  try {
    // Not a regex: a browser reads `\` as `/`, and skips tabs and line breaks
    url = new URL(next, SITE);
  } catch {
    return '/';
  }

  const path = `${url.pathname}${url.search}${url.hash}`;
  // `/.//evil.example` has the path `//evil.example`, which is another site
  // when it is used as a URL.
  const isSafe =
    url.origin === SITE &&
    !path.startsWith('//') &&
    path.length <= MAX_NEXT_LENGTH;
  return isSafe ? path : '/';
}

/**
 * The `next` for a redirect from the page `url` to `loginUrl`. The login page
 * redirects to itself when it gets a session cookie that is rejected. Then it
 * keeps the `next` it has, or the user would see it again after the login.
 */
export function getNextFromPage(url: string, loginUrl: string): string {
  const page = getSafeNext(url);
  const { pathname, searchParams } = new URL(page, SITE);

  return pathname === new URL(loginUrl, SITE).pathname
    ? getSafeNext(searchParams.get('next'))
    : page;
}

/** Adds `next` and `error` to the query of `loginUrl`. */
export function createLoginUrl(
  loginUrl: string,
  { next = '/', error }: { next?: string; error?: string },
): string {
  const params = new URLSearchParams();
  if (error !== undefined) {
    params.set('error', error);
  }
  if (next !== '/') {
    params.set('next', next);
  }
  if (params.size === 0) {
    return loginUrl;
  }

  const hashIndex = loginUrl.indexOf('#');
  const end = hashIndex === -1 ? loginUrl.length : hashIndex;
  const url = loginUrl.slice(0, end);
  const separator = url.includes('?') ? '&' : '?';
  return `${url}${separator}${params}${loginUrl.slice(end)}`;
}
