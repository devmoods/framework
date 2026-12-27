import {
  registerDefaultCommands,
  registerJobCommands,
  registerManagementCommand,
  resources,
  runManagementCommands,
  withResources,
  sql,
} from '@devmoods/express-extras';

import { app } from './api/index.js';
import { seed } from './api/seed.js';
import { jobBackend, postgres, redis } from './api/setup.js';
import { sync } from './api/sync.js';

registerDefaultCommands(app);
// manage jobs failed, jobs retry and jobs delete-failed
registerJobCommands(jobBackend);

registerManagementCommand((command, cli) => {
  command('seed')
    .description('Add a demo trip for ola@example.com and kari@example.com')
    .action(
      // The sync engine tells the devices about the changes
      cli.wrap(() => seed(), { resources: [resources.redis(redis)] }),
    );
});

registerManagementCommand((command, cli) => {
  command('prune')
    .description('Delete what is too old to be needed. Run it once a day.')
    .action(
      cli.wrap(async () => {
        // The IDs of operations make sure that one that is sent twice is
        // applied once. Nobody sends one again after this long. What users
        // deleted that long ago is really deleted.
        const { operations, rows } = await sync.prune({
          before: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000),
          deletedRows: true,
        });
        await postgres.query(
          sql`DELETE FROM trip_invites WHERE expires_at < now()`,
        );
        // Emails that failed all their retries. Their login codes stopped
        // working long ago; a day is left to see why they failed.
        const failedJobs = await jobBackend.deleteFailedJobs({
          before: new Date(Date.now() - 24 * 60 * 60 * 1000),
        });
        cli.writeLine(
          `Deleted ${operations} operations, ${rows} rows and ${failedJobs} failed jobs\n`,
        );
      }),
    );
});

// Ends the pools when the command is done, also when it fails.
await withResources([resources.postgres(postgres)], () =>
  runManagementCommands(),
);
