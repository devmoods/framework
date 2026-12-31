import { hideTemporaryTokens } from '../temporaryToken.js';

test('skips replacement for a short URL without the token prefix', () => {
  const url = '/api/v1/cabins?search='.padEnd(64, 'a');
  const replace = vi.spyOn(String.prototype, 'replace');

  const shown = hideTemporaryTokens(url);
  const calls = replace.mock.calls.length;
  replace.mockRestore();

  expect(shown).toBe(url);
  expect(calls).toBe(0);
});

test('checks a long URL for tokens without a separate prefix search', () => {
  const path = `/search?q=${'x'.repeat(80)}&next=`;
  const token = Buffer.from('{"payload":{}}').toString('base64url');
  const includes = vi.spyOn(String.prototype, 'includes');

  const shown = hideTemporaryTokens(`${path}${token}`);
  const calls = includes.mock.calls.length;
  includes.mockRestore();

  expect(shown).toBe(`${path}[redacted]`);
  expect(calls).toBe(0);
});

test('hides every token even after an incomplete prefix', () => {
  const prefix = Buffer.from('{"payload":{').toString('base64url');
  const partial = prefix.slice(0, -1);
  const url = `/${partial}/${prefix}a_B-2?next=/${prefix}3`;

  expect(hideTemporaryTokens(url)).toBe(
    `/${partial}/[redacted]?next=/[redacted]`,
  );
});
