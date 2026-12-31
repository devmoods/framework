/**
 * A token from `createTemporaryToken()`, anywhere in a text. They are JSON in
 * base64url, and all start with `{"payload":{`.
 */
const TOKEN_PREFIX = Buffer.from('{"payload":{').toString('base64url');
const TEMPORARY_TOKEN = new RegExp(`${TOKEN_PREFIX}[\\w-]*`, 'g');

/**
 * Replaces the temporary tokens in `text`, for the logs: who has one from a
 * login link can log in with it. The token can be in a path, in a query param
 * with any name, or in a URL in a query param: its characters are the same
 * when they are URL-encoded.
 */
export function hideTemporaryTokens(text: string): string {
  // On Node 26, checking the prefix first saves time on short log fields
  // but can cost more than the replacement on a long URL.
  if (text.length <= 64 && !text.includes(TOKEN_PREFIX)) {
    return text;
  }
  return text.replace(TEMPORARY_TOKEN, '[redacted]');
}
