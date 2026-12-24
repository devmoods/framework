import * as fc from 'fast-check';

import { createLoginUrl, getSafeNext } from '../next.js';

test.each([
  ['/', '/'],
  ['/bookings/12?a=b&c=d#e', '/bookings/12?a=b&c=d#e'],
  ['/søk?q=å', '/s%C3%B8k?q=%C3%A5'],
  ['/a "b"\n<c>', '/a%20%22b%22%3Cc%3E'],
  [`/${'a'.repeat(2047)}`, `/${'a'.repeat(2047)}`],
])('getSafeNext(%j) is a page on this site', (next, expected) => {
  expect(getSafeNext(next)).toBe(expected);
});

test.each([
  undefined,
  null,
  12,
  ['/bookings'],
  '',
  'bookings',
  'https://evil.example',
  'javascript:alert(1)',
  '//evil.example',
  '//evil.example/bookings',
  '/\\evil.example',
  '/\t/evil.example/bookings',
  '/\n\\evil.example',
  '/.//evil.example',
  '/a/..//evil.example',
  '//[',
  `/${'a'.repeat(2048)}`,
])('getSafeNext(%j) is the front page', (next) => {
  expect(getSafeNext(next)).toBe('/');
});

test('getSafeNext() never leaves the site, and is safe in an HTML attribute', () => {
  const part = fc.oneof(
    fc.constantFrom('/', '\\', '.', '..', '\t', '\n', '@', ':', '?', '#'),
    fc.constantFrom('"', '<', '>', '&', 'evil.example', 'https:'),
    fc.string({ unit: 'binary' }),
  );
  const input = fc.array(part).map((parts) => `/${parts.join('')}`);

  void fc.assert(
    fc.property(input, (next) => {
      const path = getSafeNext(next);

      expect(new URL(path, 'https://app.example').origin).toBe(
        'https://app.example',
      );
      expect(path).toMatch(/^\/[^\s"<>]*$/);
      expect(getSafeNext(path)).toBe(path);
    }),
    { numRuns: 1000 },
  );
});

test.each([
  ['/login', {}, '/login'],
  ['/login', { next: '/' }, '/login'],
  ['/login', { next: '/a?b=c&d' }, '/login?next=%2Fa%3Fb%3Dc%26d'],
  ['/login?lang=no', { next: '/a' }, '/login?lang=no&next=%2Fa'],
  ['/login#form', { next: '/a' }, '/login?next=%2Fa#form'],
  [
    '/',
    { next: '/a', error: 'google_login' },
    '/?error=google_login&next=%2Fa',
  ],
])('createLoginUrl(%j, %j)', (loginUrl, params, expected) => {
  expect(createLoginUrl(loginUrl, params)).toBe(expected);
});
