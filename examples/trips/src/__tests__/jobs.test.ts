import { postgresJobsTableDiff, sql } from '@devmoods/express-extras';
import { testIsolation } from '@devmoods/postgres/vitest';

import { sendEmailJob } from '../api/jobs.js';
import { postgres } from '../api/setup.js';

const isolate = testIsolation(postgres);

test(
  'the jobs table is what this version of express-extras needs',
  isolate.transaction(async () => {
    // Fails after an upgrade that changes the table. Do not change
    // 4_jobs.sql then, add a migration that makes these lines go away.
    expect(await postgresJobsTableDiff(postgres)).toEqual([]);
  }),
);

test(
  'a job is saved in the table',
  isolate.transaction(async () => {
    const jid = await sendEmailJob.delay({
      to: 'ola@example.com',
      subject: 'Hello',
      message: 'Hello',
    });

    expect(
      await postgres.get(
        sql`SELECT job_name, args->>'to' AS "to" FROM express_extras_jobs WHERE id = ${jid}`,
      ),
    ).toEqual({ job_name: 'sendEmail', to: 'ola@example.com' });
  }),
);
