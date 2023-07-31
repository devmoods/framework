import bunyan from 'bunyan';

import { useRequestId } from './context.js';
import type { CreateSentry } from './sentry.js';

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

  /**
   * Defaults to `process.env.NODE_ENV === 'test'`
   */
  silent?: () => boolean;
}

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
  silent = () => process.env.NODE_ENV === 'test',
}: LoggerOptions) {
  if (_loggers.has(name)) {
    throw new Error(`A logger named ${name} already exists`);
  }

  const logger = bunyan.createLogger({
    name,
    serializers: bunyan.stdSerializers,
  });

  if (silent()) {
    logger.level(bunyan.FATAL + 1);
  }

  function getFinalContext(context: Record<string, any>) {
    return {
      ...defaultGetContext(),
      ...getContext?.(),
      ...context,
    };
  }

  const api = {
    debug(message: string, context: { [key: string]: any } = {}) {
      return logger.debug(getFinalContext(context), message);
    },
    info(message: string, context: { [key: string]: any } = {}) {
      return logger.info(getFinalContext(context), message);
    },
    warn(message: string, context: { [key: string]: any } = {}) {
      return logger.warn(getFinalContext(context), message);
    },
    error(error: Error | null, message?: string) {
      const context = getFinalContext({ err: error });

      if (_sentryClient != null) {
        _sentryClient.captureException(error, {
          tags: context,
        });
      }

      return logger.error(context, message || error?.message);
    },
    fatal(error: Error | null, message?: string) {
      const context = getFinalContext({ err: error });

      if (_sentryClient != null) {
        _sentryClient.captureException(error, {
          tags: context,
        });
      }

      return logger.fatal(context, message);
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
