import express from 'express';
import { afterEach, expect, test, vi } from 'vitest';

import { createLogger } from '../logger.js';
import { createSentry } from '../sentry.js';

afterEach(() => {
  vi.resetAllMocks();
});

test('createSentry app', () => {
  const app = express();
  const sentry = createSentry();
  vi.spyOn(sentry.client, 'init');

  sentry.init(app);

  expect(sentry.client.init).toHaveBeenCalled();
});

test('createSentry attach to loggers', () => {
  const logger = createLogger({ name: 'test' });
  const sentry = createSentry();
  vi.spyOn(sentry.client, 'captureException');

  sentry.init(null);

  logger.error(new Error());

  expect(sentry.client.captureException).toHaveBeenCalled();
});
