import * as os from 'node:os';

import { config } from '@devmoods/config';
import * as Sentry from '@sentry/node';

import { useAnonymousSession, useRequestId } from './context.js';

export type LoggerContext = Record<string, any>;

export interface LoggerOutputWriter {
  write(chunk: any): boolean;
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

  /* Default log level */
  level?: string;

  output?: LoggerOutputWriter;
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

function defaultGetContext() {
  const nameArgIndex = process.argv.indexOf('--name');

  const globalContext = _getGlobalContextFns.reduce((acc, fn) => {
    return Object.assign(acc, fn());
  }, {});

  return {
    /* c8 ignore next 1 */
    app: nameArgIndex > -1 ? process.argv.at(nameArgIndex + 1) : undefined,
    requestId: useRequestId(),
    sessionId: useAnonymousSession(),
    ...globalContext,
  };
}

export type Logger = ReturnType<typeof createLogger>;

export function createLogger({
  name,
  getContext,
  level = config.LOG_LEVEL,
  output = process.stdout,
}: LoggerOptions) {
  if (_loggers.has(name)) {
    throw new Error(`A logger named ${name} already exists`);
  }

  const hostname = os.hostname();
  const pid = process.pid;
  const env = process.env.NODE_ENV;

  const logLevelName = level.toUpperCase();
  const logLevel =
    logLevelName in LEVELS
      ? LEVELS[logLevelName as keyof typeof LEVELS]
      : LEVELS.INFO;

  function getFinalContext(context: Record<string, any>) {
    return {
      ...defaultGetContext(),
      ...getContext?.(),
      ...context,
    };
  }

  const sentryMapping = {
    [LEVELS.TRACE]: 'trace',
    [LEVELS.DEBUG]: 'debug',
    [LEVELS.INFO]: 'info',
    [LEVELS.WARN]: 'warn',
    [LEVELS.ERROR]: 'error',
    [LEVELS.FATAL]: 'fatal',
  } as const;

  // eslint-disable-next-line @typescript-eslint/no-shadow
  function log(level: number, message: string, context: LoggerContext) {
    if (level < logLevel) {
      return;
    }

    const attributes = {
      level: LEVELS_TO_NAME[level],
      env,
      hostname,
      pid,
      name,
      ...context,
      time: new Date().toISOString(),
      v: 1,
    };

    output.write(`${JSON.stringify({ message, ...attributes })}\n`);

    /* c8 ignore next 4 */
    if (Sentry.isInitialized()) {
      const fn = sentryMapping[level as keyof typeof sentryMapping];
      Sentry.logger[fn](message, attributes);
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

      /* c8 ignore next 5 */
      if (Sentry.isInitialized()) {
        Sentry.captureException(error, {
          tags: finalContext,
        });
      }

      return log(LEVELS.ERROR, message || error?.message || '', {
        ...finalContext,
        err: error?.stack,
      });
    },
    fatal(error: Error | null, message?: string, context: LoggerContext = {}) {
      const finalContext = getFinalContext(context);

      /* c8 ignore next 5 */
      if (Sentry.isInitialized()) {
        Sentry.captureException(error, {
          tags: finalContext,
        });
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
