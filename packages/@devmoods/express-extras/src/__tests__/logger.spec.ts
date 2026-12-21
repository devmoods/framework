import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import * as http from 'node:http';
import { type AddressInfo } from 'node:net';
import { Writable } from 'node:stream';

import { type LoggerAdapter } from '@devmoods/observability';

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
  createLoggerFactory,
} from '../logger.js';
import { before } from '../middleware.js';
import { createRouter } from '../router.js';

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

  expect(Array.from(getLoggers().keys()).slice(-3)).toEqual([
    'foo',
    'bar',
    'baz',
  ]);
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

test('lines below the level do not build the context', () => {
  const output = createMockStdout();
  const getContext = vi.fn(() => ({ foo: 'bar' }));
  const getGlobalContext = vi.fn(() => ({ app: 'test-app' }));
  setGlobalLoggerContext(getGlobalContext);

  const logger = createLogger({
    name: randomUUID(),
    outputs: [new JsonStreamAdapter(output)],
    level: 'WARN',
    getContext,
  });

  logger.debug('debug');
  logger.info('info');

  expect(getContext).not.toHaveBeenCalled();
  expect(getGlobalContext).not.toHaveBeenCalled();
  expect(output.getOutput()).toBe('');

  logger.warn('warn');

  expect(getContext).toHaveBeenCalledTimes(1);
  expect(getGlobalContext).toHaveBeenCalledTimes(1);
  expect(output.getOutput()).toContain('"foo":"bar"');
  expect(output.getOutput()).toContain('"app":"test-app"');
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
  const adapter = new JsonStreamAdapter(createMockStdout());
  addDefaultLoggerOutput(adapter);
  addDefaultLoggerOutput(adapter);
  const logger = getLogger();
  logger.info('Hello World');
  clearDefaultLoggerOutputs();
});

test('logger preserves envelope fields and serializes circular references, shared objects, and BigInt', async () => {
  const { overrideConfig } = await import('@devmoods/config');
  const output = createMockStdout();
  const loggerName = `safe-${randomUUID()}`;
  const logger = createLogger({
    name: loggerName,
    outputs: [new JsonStreamAdapter(output)],
  });

  const shared = { id: 42n };
  const circular: Record<string, unknown> = { label: 'loop' };
  circular.self = circular;

  // LOG_LEVEL is read when the line is logged
  const reset = overrideConfig({ LOG_LEVEL: undefined as any });
  try {
    logger.info('kept message', {
      name: 'user-name',
      level: 'custom',
      message: 'user-message',
      first: shared,
      second: shared,
      circular,
    });
  } finally {
    reset();
  }

  const parsed = JSON.parse(output.getOutput());

  expect(parsed).toMatchObject({
    level: 'info',
    name: loggerName,
    message: 'kept message',
    first: { id: '42' },
    second: { id: '42' },
    circular: { label: 'loop', self: '[Circular]' },
  });
});

class CaptureAdapter implements LoggerAdapter {
  lines: Record<string, any>[] = [];
  errors: [Error | null, Record<string, any> | undefined][] = [];
  captureError(error: Error | null, attributes?: Record<string, any>) {
    this.errors.push([error, attributes]);
  }

  write(log: Record<string, any>) {
    this.lines.push(log);
  }
}

describe('createLoggerFactory', () => {
  test('two factories log to their own outputs and context, not the global ones', () => {
    const globalOutput = new CaptureAdapter();
    addDefaultLoggerOutput(globalOutput);
    setGlobalLoggerContext(() => ({ global: true }));
    const a = new CaptureAdapter();
    const b = new CaptureAdapter();
    const factoryA = createLoggerFactory({
      outputs: [a],
      level: 'info',
      getContext: () => ({ app: 'a' }),
    });
    const factoryB = createLoggerFactory({ outputs: [b], level: 'debug' });

    try {
      factoryA.getLogger('auth').info('from a', { x: 1 });
      factoryA.getLogger('auth').debug('below the level of a');
      factoryB.getLogger('auth').debug('from b');
    } finally {
      clearDefaultLoggerOutputs();
    }

    expect(a.lines).toEqual([
      expect.objectContaining({
        app: 'a',
        name: 'auth',
        level: 'info',
        message: 'from a',
        x: 1,
      }),
    ]);
    expect(a.lines[0]).not.toHaveProperty('global');
    expect(b.lines).toEqual([
      expect.objectContaining({ name: 'auth', level: 'debug', app: undefined }),
    ]);
    expect(globalOutput.lines).toEqual([]);
    expect(factoryA.getLogger('auth')).toBe(factoryA.getLogger('auth'));
    expect(factoryA.getLogger()).not.toBe(factoryB.getLogger());
  });

  test('getLogger() and createLogger() loggers use the factory inside run()', async () => {
    const output = new CaptureAdapter();
    const factory = createLoggerFactory({
      outputs: [output],
      level: 'debug',
      getContext: () => ({ app: 'scoped' }),
    });
    const library = getLogger(`library-${randomUUID()}`);
    const own = new CaptureAdapter();
    const withOwnOptions = createLogger({
      name: randomUUID(),
      outputs: [own],
      level: 'warn',
      getContext: () => ({ logger: 'own' }),
    });

    library.debug('outside');
    await factory.run(async () => {
      library.debug('inside');
      await new Promise((resolve) => setImmediate(resolve));
      library.info('after await');
      withOwnOptions.info('below its own level');
      withOwnOptions.warn('to its own output');
    });
    library.debug('outside again');

    expect(output.lines.map((line) => line.message)).toEqual([
      'inside',
      'after await',
    ]);
    expect(output.lines[0]).toMatchObject({ app: 'scoped', level: 'debug' });
    expect(own.lines).toEqual([
      expect.objectContaining({
        message: 'to its own output',
        app: 'scoped',
        logger: 'own',
      }),
    ]);
  });

  test('a factory logger keeps its factory inside the run() of another', () => {
    const a = new CaptureAdapter();
    const b = new CaptureAdapter();
    const factoryA = createLoggerFactory({ outputs: [a] });
    const factoryB = createLoggerFactory({ outputs: [b] });

    factoryB.run(() => {
      factoryA.getLogger().fatal(new Error('in a'));
      factoryA.run(() => getLogger().fatal(new Error('nested')));
      getLogger().fatal(new Error('in b'));
    });

    expect(a.lines.map((line) => line.message)).toEqual(['in a', 'nested']);
    expect(b.lines.map((line) => line.message)).toEqual(['in b']);
  });

  test('error() and fatal() send the error to the factory outputs', () => {
    const output = new CaptureAdapter();
    const factory = createLoggerFactory({
      outputs: [output],
      level: 'fatal',
      getContext: () => ({ app: 'scoped' }),
    });
    const error = new Error('boom');

    factory.run(() => getLogger().error(error, 'below the level'));
    factory.getLogger().fatal(error);

    expect(output.errors).toEqual([
      [error, expect.objectContaining({ app: 'scoped' })],
      [error, expect.objectContaining({ app: 'scoped' })],
    ]);
    expect(output.lines).toEqual([
      expect.objectContaining({ level: 'fatal', message: 'boom' }),
    ]);
  });

  test('error() and fatal() take the message first when there is no error', () => {
    const output = new CaptureAdapter();
    const logger = createLoggerFactory({
      outputs: [output],
      level: 'debug',
    }).getLogger();

    logger.error('no error', { orderId: 1 });
    logger.fatal('no context');

    expect(output.errors).toEqual([
      [null, expect.objectContaining({ orderId: 1 })],
      [null, expect.any(Object)],
    ]);
    expect(output.lines).toEqual([
      expect.objectContaining({
        level: 'error',
        message: 'no error',
        orderId: 1,
        err: undefined,
      }),
      expect.objectContaining({ level: 'fatal', message: 'no context' }),
    ]);
  });

  test('error() makes a value that is not an Error one', () => {
    const output = new CaptureAdapter();
    const logger = createLoggerFactory({
      outputs: [output],
      level: 'debug',
    }).getLogger();
    const thrown = { code: 42 };

    logger.error('a thrown string', 'failed', { orderId: 1 });
    logger.error(thrown);
    logger.error(undefined, 'nothing was thrown');
    logger.error('another thrown string', undefined, { orderId: 2 });

    const [[fromString], [fromObject], [fromUndefined]] = output.errors;

    expect(fromString).toEqual(new Error('a thrown string'));
    expect(fromString?.cause).toBe('a thrown string');
    expect(fromObject).toEqual(new Error('{ code: 42 }'));
    expect(fromObject?.cause).toBe(thrown);
    expect(fromUndefined).toBeNull();
    expect(output.lines).toEqual([
      expect.objectContaining({
        message: 'failed',
        orderId: 1,
        err: expect.stringContaining('Error: a thrown string'),
      }),
      expect.objectContaining({ message: '{ code: 42 }' }),
      expect.objectContaining({ message: 'nothing was thrown' }),
      expect.objectContaining({
        message: 'another thrown string',
        orderId: 2,
        err: expect.stringContaining('Error: another thrown string'),
      }),
    ]);
  });

  test('defaults to JSON on stdout at LOG_LEVEL', async () => {
    const { overrideConfig } = await import('@devmoods/config');
    // Made before the override: LOG_LEVEL is read when a line is logged
    const logger = createLoggerFactory().getLogger();
    const reset = overrideConfig({ LOG_LEVEL: 'warn' });
    const write = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    try {
      logger.info('below the level');
      logger.warn('to stdout');
    } finally {
      reset();
    }

    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(write.mock.calls[0][0]))).toMatchObject({
      level: 'warn',
      message: 'to stdout',
    });
  });

  test('requests to a server started inside run() log to the factory', async () => {
    const output = new CaptureAdapter();
    const factory = createLoggerFactory({ outputs: [output], level: 'info' });
    const app = createRouter();
    app.use(before());
    app.get('/', (req, res) => {
      res.status(204).end();
    });

    const server = factory.run(() => http.createServer(app).listen(0));
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    try {
      const response = await fetch(`http://localhost:${port}/`);

      expect(response.status).toBe(204);
      await expect.poll(() => output.lines.length).toBe(2);
    } finally {
      server.close();
    }

    expect(output.lines).toEqual([
      expect.objectContaining({
        name: 'http',
        message: 'http request',
        path: '/',
      }),
      expect.objectContaining({
        name: 'http',
        message: 'http response',
        status: 204,
      }),
    ]);
  });
});
