import { app, logger, postgres, redis, server } from './app';
import { listen } from '..';

listen(server, {
  port: app.get('port'),
  logger,
  async onShutdown() {
    await Promise.all([redis.end(), postgres.end()]);
  },
});
