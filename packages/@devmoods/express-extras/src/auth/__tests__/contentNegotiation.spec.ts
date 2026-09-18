import express, { type Request } from 'express';

import { prefersHtml } from '../contentNegotiation.js';

test.each([
  [undefined, false],
  ['*/*', false],
  ['application/json', false],
  ['text/html', true],
  ['application/json, text/html;q=0.5', false],
  ['text/html, application/json;q=0.5', true],
] as const)('prefersHtml(%s)', (accept, expected) => {
  const req = Object.assign(Object.create(express.request) as Request, {
    headers: accept == null ? {} : { accept },
  });

  expect(prefersHtml(req)).toBe(expected);
});
