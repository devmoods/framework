import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';

import { requestContext, setRequestContext, useRequestId } from '../context.js';
import {
  clearGlobalLoggerContext,
  createLogger,
  getLogger,
  getLoggers,
  JsonStreamAdapter,
  setGlobalLoggerContext,
  addDefaultLoggerOutput,
  clearDefaultLoggerOutputs,
} from '../logger.js';
import { SentryLoggerAdapter } from '../sentry.js';

function createMockStdout() {
  let output = '';

  class MockWritable extends Writable {
    getOutput() {
      return output;
    }
    clear() {
      output = '';
    }
  }

  const writable = new MockWritable({
    write(chunk, _enc, cb) {
      output += chunk.toString(); // accumulate as string
      cb();
    },
  });

  writable.getOutput = () => output;
  writable.clear = () => {
    output = '';
  };

  return writable;
}

beforeEach(() => {
  clearGlobalLoggerContext();
});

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
  addDefaultLoggerOutput(new SentryLoggerAdapter());
  const logger = createLogger({
    name: 'log-level-test',
    getContext() {
      return {
        foo: 'bar',
      };
    },
  });

  logger.debug('debug');
  logger.info('info');
  logger.warn('warn');
  logger.error(new Error());
  logger.fatal(new Error());
});

test('logger with global context', () => {
  const output = createMockStdout();

  const logger = createLogger({
    name: randomUUID(),
    outputs: [new JsonStreamAdapter(output)],
    level: 'DEBUG',
  });

  setGlobalLoggerContext(() => ({
    app: 'test-app',
  }));

  setGlobalLoggerContext(() => ({
    foo: 'bar',
  }));

  logger.info('Hello World');

  expect(output.getOutput()).toContain('"app":"test-app"');
  expect(output.getOutput()).toContain('"foo":"bar"');

  output.clear();
  clearGlobalLoggerContext();

  logger.info('Hello World');
  expect(output.getOutput()).not.toContain('"app":"test-app"');
  expect(output.getOutput()).not.toContain('"foo":"bar"');
});

test('logger with all context', () => {
  const output = createMockStdout();

  const logger = createLogger({
    name: randomUUID(),
    outputs: [new JsonStreamAdapter(output)],
    level: 'DEBUG',
  });

  setGlobalLoggerContext(() => ({
    app: 'test-app',
  }));

  logger.info('Hello World');

  expect(output.getOutput()).toContain('"app":"test-app"');

  logger.info('Hello World', { app: 'test-app-2' });

  expect(output.getOutput()).toContain('"app":"test-app-2"');
});

test('logger default context', () => {
  const output = createMockStdout();

  const logger = createLogger({
    name: randomUUID(),
    outputs: [new JsonStreamAdapter(output)],
    level: 'DEBUG',
  });

  setGlobalLoggerContext(() => ({
    baz: 1,
    requestId: useRequestId(),
  }));

  requestContext.run(new Map(), () => {
    setRequestContext('requestId', '123');
    logger.info('Hello World', { foo: 'bar' });
  });

  expect(JSON.parse(output.getOutput())).toEqual({
    env: 'test',
    hostname: expect.any(String),
    pid: expect.any(Number),
    requestId: '123',
    name: expect.any(String),
    time: expect.any(String),
    v: 1,
    message: 'Hello World',
    level: 'info',
    foo: 'bar',
    baz: 1,
  });
});

test('clearDefaultLoggerOutputs', () => {
  const adapter = new SentryLoggerAdapter();
  addDefaultLoggerOutput(adapter);
  addDefaultLoggerOutput(adapter);
  const logger = getLogger();
  logger.info('Hello World');
  clearDefaultLoggerOutputs();
});
