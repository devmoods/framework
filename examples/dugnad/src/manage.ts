import {
  registerDefaultCommands,
  registerJobCommands,
  registerManagementCommand,
  resources,
  runManagementCommands,
  withResources,
} from '@devmoods/express-extras';

import { app } from './api/index.js';
import { seed } from './api/seed.js';
import { jobBackend, postgres } from './api/setup.js';

registerDefaultCommands(app);
// manage jobs failed, jobs retry and jobs delete-failed
registerJobCommands(jobBackend);

registerManagementCommand((command, cli) => {
  command('seed')
    .description(
      'Add a demo dugnad for ola@example.com and kari@example.com, once',
    )
    .action(cli.wrap(() => seed()));
});

await withResources([resources.postgres(postgres)], () =>
  runManagementCommands(),
);
