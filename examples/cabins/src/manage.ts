import {
  registerDefaultCommands,
  registerManagementCommand,
  runManagementCommands,
} from '@devmoods/express-extras';

import { takeDueReminders } from './api/bookings.js';
import { bookingReminderEmail } from './api/emails.js';
import { createServer } from './api/index.js';
import { sendEmailJob } from './api/jobs.js';
import { seed } from './api/seed.js';
import { postgres } from './api/setup.js';
import { getUserByEmail, updateUser } from './api/users.js';

const server = await createServer(false);
registerDefaultCommands(server);

registerManagementCommand((command, cli) => {
  command('seed')
    .description('Fill an empty database with demo data')
    .action(
      cli.wrap(async () => {
        const result = await seed();
        cli.writeLine(
          `Added ${result.cabins} cabins and ${result.users} users\n`,
        );
      }),
    );
});

registerManagementCommand((command, cli) => {
  command('send-reminders')
    .description('Email the guests that arrive tomorrow. Run it once a day.')
    .action(
      cli.wrap(async () => {
        const reminders = await takeDueReminders();
        for (const reminder of reminders) {
          await sendEmailJob.delay(bookingReminderEmail(reminder));
        }
        cli.writeLine(`Sent ${reminders.length} reminders\n`);
      }),
    );
});

registerManagementCommand((command, cli) => {
  command('make-superuser <email>')
    .description('Give a user access to /superadmin')
    .action(
      cli.wrap(async (email: string) => {
        const user = await getUserByEmail(email);
        await updateUser(user.id, { is_superuser: true });
      }),
    );
});

await runManagementCommands();
await postgres.end();
