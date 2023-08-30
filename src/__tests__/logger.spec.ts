import { expect, test } from 'vitest';

import {
  attachSentryClientToLoggers,
  createLogger,
  getLogger,
  getLoggers,
  setGlobalLoggerContext,
} from '../logger.js';
import { createSentry } from '../sentry.js';

test('createLogger', () => {
  createLogger({ name: 'foo' });
  createLogger({ name: 'bar' });

  expect(Array.from(getLoggers().keys())).toEqual(['foo', 'bar']);
  expect(() => createLogger({ name: 'foo' })).toThrow();
});

test('getLogger', () => {
  getLogger('test');
  getLogger('foo');
});

test('log levels', () => {
  const logger = createLogger({
    name: 'log-level-test',
    silent: () => true,
    getContext() {
      return {
        foo: 'bar',
      };
    },
  });

  attachSentryClientToLoggers(createSentry({ dsn: '' }).client);

  setGlobalLoggerContext(() => ({
    app: 'vitest',
  }));

  logger.debug('debug');
  logger.info('info');
  logger.warn('warn');
  logger.error(new Error());
  logger.fatal(new Error());
});
