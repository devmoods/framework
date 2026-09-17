import { expect, test } from 'vitest';

import {
  getApiRootUrl,
  getRouterBasename,
  normalizeBasename,
} from './basename.js';

test('basename helpers support root and trim trailing slashes', () => {
  expect(normalizeBasename('/')).toBe('');
  expect(getApiRootUrl('/')).toBe('/api');
  expect(getRouterBasename('/')).toBe('/');
  expect(getApiRootUrl('/tools/admin/')).toBe('/tools/admin/api');
  expect(getRouterBasename('/tools/admin/')).toBe('/tools/admin');
});
