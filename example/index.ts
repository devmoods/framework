import { listen } from '../src';
import { app, logger, onShutdown, server } from './app';

listen(server, {
  port: app.get('port'),
  logger,
  onShutdown,
});
