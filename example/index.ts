import { listen } from '../src';
import { app, logger, postgres, redis, server } from './app';

listen(server, {
  port: app.get('port'),
  logger,
  async onShutdown() {
    await Promise.all([redis.end(), postgres.end()]);
  },
});
