import * as os from 'node:os';
import { type Duplex } from 'node:stream';

import { useRequestId } from './context.js';
import { type CreateSentry } from './sentry.js';
import { readEnv } from './utils.js';

export type LoggerContext = Record<string, any>;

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

  output?: Duplex;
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
let _sentryClient: CreateSentry['client'] | undefined;

export function attachSentryClientToLoggers(
  sentryClient: CreateSentry['client'],
) {
  _sentryClient = sentryClient;
}

let _globalGetContext: (() => LoggerContext) | undefined;

export function setGlobalLoggerContext(getContext: () => LoggerContext) {
  _globalGetContext = getContext;
}

function defaultGetContext() {
  return {
    requestId: useRequestId(),
    ..._globalGetContext?.(),
  };
}

export type Logger = ReturnType<typeof createLogger>;

export function createLogger({
  name,
  getContext,
  level = readEnv('LOG_LEVEL', 'INFO'),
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

  // eslint-disable-next-line @typescript-eslint/no-shadow
  function log(level: number, message: string, context: LoggerContext) {
    const payload = JSON.stringify({
      level: LEVELS_TO_NAME[level],
      env,
      hostname,
      pid,
      name,
      message,
      ...context,
      time: new Date().toISOString(),
      v: 1,
    });

    if (level >= logLevel) {
      output.write(payload + '\n');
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

      if (_sentryClient != null) {
        _sentryClient.captureException(error, {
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

      if (_sentryClient != null) {
        _sentryClient.captureException(error, {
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
