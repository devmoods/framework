import bunyan from 'bunyan';

export interface LoggerOptions {
  /**
   * Name of the logger
   */
  name: string;

  /**
   * Context to attach to each log line
   */
  getContext: () => { [key: string]: any };
}

export function createLogger({ name, getContext }: LoggerOptions) {
  const logger = bunyan.createLogger({
    name,
    serializers: bunyan.stdSerializers,
  });

  if (process.env.NODE_ENV === 'test') {
    logger.level(bunyan.FATAL + 1);
  }

  return {
    debug(message: string, context: { [key: string]: any } = {}) {
      return logger.child(getContext(), true).debug(context, message);
    },
    info(message: string, context: { [key: string]: any } = {}) {
      return logger.child(getContext(), true).info(context, message);
    },
    warn(message: string, context: { [key: string]: any } = {}) {
      return logger.child(getContext(), true).warn(context, message);
    },
    error(error: Error | null, message?: string) {
      return logger
        .child(getContext(), true)
        .error(error, message || error?.message);
    },
    fatal(error: Error | null, message?: string) {
      return logger.child(getContext(), true).fatal(error, message);
    },
  };
}
