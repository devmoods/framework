import * as os from 'node:os';
import { type Writable } from 'node:stream';

import { config } from '@devmoods/config';
import * as Sentry from '@sentry/node';

import { type LoggerAdapter } from '@devmoods/observability';

export type LoggerContext = Record<string, any>;

export class JsonStreamAdapter implements LoggerAdapter {
  #stream: Writable;
  constructor(stream: Writable) {
    this.#stream = stream;
  }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  captureError(error: Error, attributes?: Record<string, any>) {}
  write(log: Record<string, any>) {
    const chunk = `${JSON.stringify(log)}\n`;
    return this.#stream.write(chunk);
  }
}

export class SentryLoggerAdapter implements LoggerAdapter {
  constructor() {}

  captureError(error: Error | null, attributes?: Record<string, any>) {
    /* v8 ignore next -- @preserve */
    if (error == null) {
      return;
    }

    /* v8 ignore next -- @preserve */
    if (Sentry.isInitialized()) {
      Sentry.captureException(error, {
        tags: attributes,
      });
    }
  }

  write(log: Record<string, any>) {
    const { message, ...attributes } = log;

    /* v8 ignore next -- @preserve */
    if (Sentry.isInitialized()) {
      const fn = log.level as
        | 'trace'
        | 'debug'
        | 'info'
        | 'warn'
        | 'error'
        | 'fatal';

      Sentry.logger[fn](message, attributes);
    }

    return true;
  }
}

export interface LoggerOptions {
  /**
   * Name of the logger
   */
  name: string;

  /**
   * Context to attach to each log line
   */
  getContext?: () => LoggerContext;

  /**
   * Default log level. Log lines below this level will be ignored.
   */
  level?: string;

  /**
   * Adapters to write logs to. By default it logs JSON to stdout.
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

const _loggers = new Map<string, Logger>();

const _getGlobalContextFns: (() => LoggerContext)[] = [];

export function setGlobalLoggerContext(getContext: () => LoggerContext) {
  _getGlobalContextFns.push(getContext);
}

export function clearGlobalLoggerContext() {
  _getGlobalContextFns.length = 0;
}

const nameArgIndex = process.argv.indexOf('--name');
/* v8 ignore next -- @preserve */
const app = nameArgIndex > -1 ? process.argv.at(nameArgIndex + 1) : undefined;
const hostname = os.hostname();
const pid = process.pid;
const env = process.env.NODE_ENV;

function baseContext() {
  const globalContext: Record<string, any> = {
    app,
    hostname,
    pid,
    env,
  };

  for (const fn of _getGlobalContextFns) {
    Object.assign(globalContext, fn());
  }

  return globalContext;
}

export type Logger = ReturnType<typeof createLogger>;

const defaultLoggerOutputs: LoggerAdapter[] = [
  new JsonStreamAdapter(process.stdout),
];

export function addDefaultLoggerOutput(output: LoggerAdapter) {
  if (defaultLoggerOutputs.includes(output)) {
    return;
  }
  defaultLoggerOutputs.push(output);
}

export function clearDefaultLoggerOutputs() {
  defaultLoggerOutputs.length = 0;
}

export function createLogger({
  name,
  getContext,
  level = config.LOG_LEVEL,
  outputs = defaultLoggerOutputs,
}: LoggerOptions) {
  if (_loggers.has(name)) {
    throw new Error(`A logger named ${name} already exists`);
  }

  const logLevelName = level.toUpperCase();
  const logLevel =
    logLevelName in LEVELS
      ? LEVELS[logLevelName as keyof typeof LEVELS]
      : LEVELS.INFO;

  function getFinalContext(context: Record<string, any>) {
    return Object.assign(baseContext(), getContext?.(), context);
  }

  // eslint-disable-next-line @typescript-eslint/no-shadow
  function log(level: number, message: string, context: LoggerContext) {
    if (level < logLevel) {
      return;
    }

    const attributes = {
      level: LEVELS_TO_NAME[level],
      name,
      ...context,
      time: new Date().toISOString(),
      v: 1,
    };

    for (const output of outputs) {
      output.write({ message, ...attributes });
    }
  }

  const api = {
    debug(message: string, context: LoggerContext = {}) {
      return log(LEVELS.DEBUG, message, getFinalContext(context));
    },
    info(message: string, context: LoggerContext = {}) {
      return log(LEVELS.INFO, message, getFinalContext(context));
    },
    warn(message: string, context: LoggerContext = {}) {
      return log(LEVELS.WARN, message, getFinalContext(context));
    },
    error(error: Error | null, message?: string, context: LoggerContext = {}) {
      const finalContext = getFinalContext(context);

      for (const output of outputs) {
        output.captureError(error, finalContext);
      }

      return log(LEVELS.ERROR, message || error?.message || '', {
        ...finalContext,
        err: error?.stack,
      });
    },
    fatal(error: Error | null, message?: string, context: LoggerContext = {}) {
      const finalContext = getFinalContext(context);

      for (const output of outputs) {
        output.captureError(error, finalContext);
      }

      return log(LEVELS.FATAL, message || error?.message || '', {
        ...finalContext,
        err: error?.stack,
      });
    },
  };

  _loggers.set(name, api);
  return api;
}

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
