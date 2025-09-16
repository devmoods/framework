import {
  createLogger,
  getLogger,
  getLoggers,
  setGlobalLoggerContext,
} from '../logger.js';

test('createLogger', () => {
  createLogger({ name: 'foo' });
  createLogger({ name: 'bar' });

  createLogger({ name: 'baz', level: 'INVALID' });

  expect(Array.from(getLoggers().keys())).toEqual(['foo', 'bar', 'baz']);
  expect(() => createLogger({ name: 'foo' })).toThrow();
});

test('getLogger', () => {
  getLogger('test');
  getLogger('foo');
});

test('log levels', () => {
  const logger = createLogger({
    name: 'log-level-test',
    getContext() {
      return {
        foo: 'bar',
      };
    },
  });

  setGlobalLoggerContext(() => ({
    app: 'vitest',
  }));

  logger.debug('debug');
  logger.info('info');
  logger.warn('warn');
  logger.error(new Error());
  logger.fatal(new Error());
});
