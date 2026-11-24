import {
  registerDefaultCommands,
  registerManagementCommand,
  runManagementCommands,
  sql,
} from '@devmoods/express-extras';

import { createServer } from './api/index.js';
import { seed } from './api/seed.js';
import { postgres, redis } from './api/setup.js';

const server = await createServer();
registerDefaultCommands(server);

registerManagementCommand((command, cli) => {
  command('seed')
    .description('Add a demo trip for ola@example.com and kari@example.com')
    .action(
      cli.wrap(async () => {
        // The sync engine tells the devices about the changes
        await redis.connect();
        await seed();
        await redis.close();
      }),
    );
});

registerManagementCommand((command, cli) => {
  command('prune')
    .description('Delete what is too old to be needed. Run it once a day.')
    .action(
      cli.wrap(async () => {
        // They make sure that an operation that is sent twice is applied once.
        // Nobody sends one again after this long.
        const { rowCount } = await postgres.query(sql`
          DELETE FROM sync_engine_operations
          WHERE created_at < now() - interval '90 days'
        `);
        await postgres.query(
          sql`DELETE FROM trip_invites WHERE expires_at < now()`,
        );
        cli.writeLine(`Deleted ${rowCount} operations\n`);
      }),
    );
});

await runManagementCommands();
await postgres.end();
