import bunyan from 'bunyan';

import { getRequestId } from './context';

export interface LoggerOptions {
  /**
   * Name of the logger
   */
  name: string;

  /**
   * Context to attach to each log line
   */
  getContext?: () => { [key: string]: any };
}

function defaultGetContext() {
  return {
    requestId: getRequestId(),
  };
}

export function createLogger({ name, getContext }: LoggerOptions) {
  const logger = bunyan.createLogger({
    name,
    serializers: bunyan.stdSerializers,
  });

  if (process.env.NODE_ENV === 'test') {
    logger.level(bunyan.FATAL + 1);
  }

  function getFinalContext() {
    return {
      ...defaultGetContext(),
      ...getContext?.(),
    };
  }

  return {
    debug(message: string, context: { [key: string]: any } = {}) {
      return logger.child(getFinalContext(), true).debug(context, message);
    },
    info(message: string, context: { [key: string]: any } = {}) {
      return logger.child(getFinalContext(), true).info(context, message);
    },
    warn(message: string, context: { [key: string]: any } = {}) {
      return logger.child(getFinalContext(), true).warn(context, message);
    },
    error(error: Error | null, message?: string) {
      return logger
        .child(getFinalContext(), true)
        .error(error, message || error?.message);
    },
    fatal(error: Error | null, message?: string) {
      return logger.child(getFinalContext(), true).fatal(error, message);
    },
  };
}
