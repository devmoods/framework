import { AsyncLocalStorage } from 'node:async_hooks';
import * as os from 'node:os';
import { type Writable } from 'node:stream';
import { inspect } from 'node:util';

import { config } from '@devmoods/config';
import { type LoggerAdapter } from '@devmoods/observability';

import { logEnabled } from './logLevel.js';

export type LoggerContext = Record<string, any>;

function safeJsonStringify(value: unknown): string {
  const ancestors: object[] = [];
  return JSON.stringify(value, function (_key, current) {
    if (typeof current === 'bigint') {
      return current.toString();
    }
    if (typeof current !== 'object' || current === null) {
      return current;
    }
    while (ancestors.length > 0 && ancestors.at(-1) !== this) {
      ancestors.pop();
    }
    if (ancestors.includes(current)) {
      return '[Circular]';
    }
    ancestors.push(current);
    return current;
  });
}

export class JsonStreamAdapter implements LoggerAdapter {
  #stream: Writable;
  constructor(stream: Writable) {
    this.#stream = stream;
  }

  // oxlint-disable-next-line @typescript-eslint/no-unused-vars
  captureError(error: Error, attributes?: Record<string, any>) {}

  write(log: Record<string, any>) {
    const chunk = `${safeJsonStringify(log)}\n`;
    return this.#stream.write(chunk);
  }
}

export interface LoggerOptions {
  /**
   * Name of the logger
   */
  name: string;

  /**
   * Context to attach to each log line, after the context of the current
   * logger factory
   */
  getContext?: () => LoggerContext;

  /**
   * Log lines below this level are ignored. Defaults to the level of the
   * current logger factory, or `LOG_LEVEL`.
   */
  level?: string;

  /**
   * Adapters to write logs to. Defaults to the outputs of the current logger
   * factory, which logs JSON to stdout.
   */
  outputs?: LoggerAdapter[];
}

const LEVELS = {
  TRACE: 10,
  DEBUG: 20,
  INFO: 30,
  WARN: 40,
  ERROR: 50,
  FATAL: 60,
} as const;

const LEVELS_TO_NAME = Object.fromEntries(
  Object.entries(LEVELS).map(([name, level]) => [level, name.toLowerCase()]),
);

interface FactoryState {
  outputs: LoggerAdapter[];
  contextFns: (() => LoggerContext)[];
  level?: number;
}

function parseLevel(level: string | undefined): number {
  const name = (level ?? '').toUpperCase();
  return name in LEVELS ? LEVELS[name as keyof typeof LEVELS] : LEVELS.INFO;
}

// The default factory. The global setters below change it.
const defaultState: FactoryState = {
  outputs: [new JsonStreamAdapter(process.stdout)],
  contextFns: [],
};

const factoryStorage = new AsyncLocalStorage<FactoryState>();

function currentState() {
  return factoryStorage.getStore() ?? defaultState;
}

const _loggers = new Map<string, Logger>();

export function setGlobalLoggerContext(getContext: () => LoggerContext) {
  defaultState.contextFns.push(getContext);
}

export function clearGlobalLoggerContext() {
  defaultState.contextFns.length = 0;
}

const nameArgIndex = process.argv.indexOf('--name');
/* v8 ignore next -- @preserve */
const app = nameArgIndex > -1 ? process.argv.at(nameArgIndex + 1) : undefined;
const hostname = os.hostname();
const pid = process.pid;

function baseContext(state: FactoryState) {
  const globalContext: Record<string, any> = {
    app,
    hostname,
    pid,
    env: process.env.NODE_ENV,
  };

  for (const fn of state.contextFns) {
    Object.assign(globalContext, fn());
  }

  return globalContext;
}

export interface LogErrorFn {
  /** Log a message without an error. */
  (message: string, context?: LoggerContext): void;
  /**
   * Log an error. A value that is not an `Error`, like a thrown string, is
   * made one, so a `catch` value can be passed as it is.
   */
  (error: unknown, message?: string, context?: LoggerContext): void;
}

export interface Logger {
  debug(message: string, context?: LoggerContext): void;
  info(message: string, context?: LoggerContext): void;
  warn(message: string, context?: LoggerContext): void;
  error: LogErrorFn;
  fatal: LogErrorFn;
}

function toError(value: unknown): Error | null {
  if (value == null) {
    return null;
  }
  if (value instanceof Error) {
    return value;
  }
  return new Error(typeof value === 'string' ? value : inspect(value), {
    cause: value,
  });
}

export function addDefaultLoggerOutput(output: LoggerAdapter) {
  if (defaultState.outputs.includes(output)) {
    return;
  }
  defaultState.outputs.push(output);
}

export function clearDefaultLoggerOutputs() {
  defaultState.outputs.length = 0;
}

interface OwnOptions {
  getContext?: () => LoggerContext;
  level?: number;
  outputs?: LoggerAdapter[];
}

// Read LOG_LEVEL when a line is logged, not when the logger is made. Modules
// make their loggers at import, and tools (Vite plugins, code generators)
// import server code without loading the config.
function configLevel() {
  return parseLevel(config.LOG_LEVEL);
}

function makeLogger(
  name: string,
  getState: () => FactoryState,
  { getContext, level, outputs }: OwnOptions,
): Logger {
  function getFinalContext(state: FactoryState, context: LoggerContext) {
    return Object.assign(baseContext(state), getContext?.(), context);
  }

  function write(
    state: FactoryState,
    lineLevel: number,
    message: string,
    context: LoggerContext,
  ) {
    const attributes = {
      ...context,
      level: LEVELS_TO_NAME[lineLevel],
      name,
      message,
      time: new Date().toISOString(),
      v: 1,
    };

    for (const output of outputs ?? state.outputs) {
      output.write(attributes);
    }
  }

  function isEnabled(state: FactoryState, lineLevel: number) {
    return lineLevel >= (level ?? state.level ?? configLevel());
  }

  // Check the level first, so skipped lines do not build the context
  function logWithContext(
    lineLevel: number,
    message: string,
    context: LoggerContext,
  ) {
    const state = getState();
    if (!isEnabled(state, lineLevel)) {
      return;
    }
    write(state, lineLevel, message, getFinalContext(state, context));
  }

  function logError(
    lineLevel: number,
    first: unknown,
    second: unknown,
    third: LoggerContext | undefined,
  ) {
    // `error('message', context)`. A thrown string followed by a message or
    // a context is `error(error, message, context)`.
    const messageFirst =
      typeof first === 'string' &&
      typeof second !== 'string' &&
      third === undefined;
    const error = messageFirst ? null : toError(first);
    const message = messageFirst ? first : (second as string | undefined);
    const context =
      (messageFirst ? (second as LoggerContext | undefined) : third) ?? {};

    const state = getState();
    const finalContext = getFinalContext(state, context);

    for (const output of outputs ?? state.outputs) {
      output.captureError(error, finalContext);
    }

    if (!isEnabled(state, lineLevel)) {
      return;
    }
    write(state, lineLevel, message || error?.message || '', {
      ...finalContext,
      err: error?.stack,
    });
  }

  const logger: Logger = {
    debug(message: string, context: LoggerContext = {}) {
      return logWithContext(LEVELS.DEBUG, message, context);
    },
    info(message: string, context: LoggerContext = {}) {
      return logWithContext(LEVELS.INFO, message, context);
    },
    warn(message: string, context: LoggerContext = {}) {
      return logWithContext(LEVELS.WARN, message, context);
    },
    error(first: unknown, second?: unknown, third?: LoggerContext) {
      return logError(LEVELS.ERROR, first, second, third);
    },
    fatal(first: unknown, second?: unknown, third?: LoggerContext) {
      return logError(LEVELS.FATAL, first, second, third);
    },
  };

  logEnabled.set(logger, (method) =>
    isEnabled(getState(), method === 'debug' ? LEVELS.DEBUG : LEVELS.INFO),
  );
  return logger;
}

/**
 * Creates a logger. Options it does not set (outputs, level, context) come
 * from the current logger factory when a line is logged: the one from
 * `factory.run()`, or else the default one.
 */
export function createLogger({
  name,
  getContext,
  level,
  outputs,
}: LoggerOptions): Logger {
  if (_loggers.has(name)) {
    throw new Error(`A logger named ${name} already exists`);
  }

  const logger = makeLogger(name, currentState, {
    getContext,
    level: level === undefined ? undefined : parseLevel(level),
    outputs,
  });

  _loggers.set(name, logger);
  return logger;
}

/**
 * Returns the logger with this name, and creates it the first time. Like
 * `createLogger()`, it logs to the current logger factory.
 */
export function getLogger(name: string = 'default'): Logger {
  const logger = _loggers.get(name);
  if (!logger) {
    return createLogger({ name });
  }
  return logger;
}

export function getLoggers() {
  return _loggers;
}

export interface LoggerFactoryOptions {
  /**
   * Adapters to write logs to. By default it logs JSON to stdout.
   */
  outputs?: LoggerAdapter[];

  /**
   * Log lines below this level are ignored. Defaults to `LOG_LEVEL`, read
   * when a line is logged.
   */
  level?: string;

  /**
   * Context to attach to each log line. It takes the place of
   * `setGlobalLoggerContext()` for this factory.
   */
  getContext?: () => LoggerContext;
}

export interface LoggerFactory {
  /**
   * Returns the logger with this name that always logs to this factory.
   */
  getLogger(name?: string): Logger;

  /**
   * Runs `fn`, and everything it starts, with this factory as the current
   * one. Loggers from `getLogger()` and `createLogger()` then use its
   * outputs, level and context.
   */
  run<T>(fn: () => T): T;
}

/**
 * Creates a logger factory with its own outputs, level and context. It does
 * not use or change the global ones, so two can run in one process.
 */
export function createLoggerFactory({
  outputs = [new JsonStreamAdapter(process.stdout)],
  level,
  getContext,
}: LoggerFactoryOptions = {}): LoggerFactory {
  const state: FactoryState = {
    outputs: [...outputs],
    contextFns: getContext ? [getContext] : [],
    level: level === undefined ? undefined : parseLevel(level),
  };
  const loggers = new Map<string, Logger>();

  return {
    getLogger(name = 'default') {
      let logger = loggers.get(name);
      if (!logger) {
        logger = makeLogger(name, () => state, {});
        loggers.set(name, logger);
      }
      return logger;
    },
    run(fn) {
      return factoryStorage.run(state, fn);
    },
  };
}
