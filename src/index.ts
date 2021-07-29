export * from './auth';
export * from './context';
export * from './email';
export * from './errors';
export * from './listen';
export * from './logger';
export * from './middleware';
export * from './postgres';
export * from './redis';
export * from './routes';
export * from './sentry';
export * from './slack';
export * from './validate';

export const envPort = (defaultPort = 3000) =>
  parseInt(process.env.PORT!, 10) || defaultPort;
