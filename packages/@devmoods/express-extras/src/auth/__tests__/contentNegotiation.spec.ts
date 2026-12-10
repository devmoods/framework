import { type IncomingMessage } from 'node:http';

import { enhanceRequest } from '../../http/request.js';
import { createRouter } from '../../router.js';
import { prefersHtml } from '../contentNegotiation.js';

test.each([
  [undefined, false],
  ['*/*', false],
  ['application/json', false],
  ['text/html', true],
  ['application/json, text/html;q=0.5', false],
  ['text/html, application/json;q=0.5', true],
] as const)('prefersHtml(%s)', (accept, expected) => {
  const req = enhanceRequest(
    {
      headers: accept == null ? {} : { accept },
    } as IncomingMessage,
    createRouter(),
    () => false,
  );

  expect(prefersHtml(req)).toBe(expected);
});
