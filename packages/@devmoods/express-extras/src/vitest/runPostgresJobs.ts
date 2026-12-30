import { escapePostgresIdentifier, type Postgres } from '@devmoods/postgres';

import {
  JOB_ID_CONTEXT_KEY,
  requestContext,
  setRequestContext,
} from '../context.js';
import { type Job, type JobWorkerOptions } from '../jobs.js';

export interface RunPostgresJobsOptions<GlobalContext> extends Pick<
  JobWorkerOptions<GlobalContext>,
  'jobs' | 'jobContext'
> {
  /** The table of the `PostgresJobBackend`. Defaults to `express_extras_jobs`. */
  table?: string;
}

/**
 * Runs the jobs that are due in the table of a `PostgresJobBackend`, one at a
 * time, until none is left. Also the jobs that these jobs add. Returns the
 * names of the jobs it ran.
 *
 * A worker runs outside the transaction of a test, so it can not see the jobs
 * the test added. This runs them inside it:
 *
 * ```ts
 * const send = vi.spyOn(email, 'send').mockResolvedValue();
 * await client.post('/bookings', { body });
 *
 * await runPostgresJobs(postgres, { jobs: [sendEmailJob] });
 *
 * expect(send).toHaveBeenCalledWith(
 *   expect.objectContaining({ to: 'ola@example.com' }),
 * );
 * ```
 *
 * It rejects with the error of the first job that fails, and there are no
 * retries. That job stays in the table, so the next call runs it again, unless
 * a query in it failed: then Postgres refuses all queries until the transaction
 * is rolled back. A job with an `at` that is later than now does not run.
 *
 * It takes all jobs it can see, so call it in a transaction or a database that
 * only the test uses, like with `testIsolation()` from
 * `@devmoods/postgres/vitest`.
 */
export async function runPostgresJobs<GlobalContext>(
  postgres: Postgres,
  {
    jobs,
    jobContext,
    table = 'express_extras_jobs',
  }: RunPostgresJobsOptions<GlobalContext>,
): Promise<string[]> {
  const name = escapePostgresIdentifier(table);
  const jobsByName = new Map(
    jobs
      .filter((job): job is Job => !!job && Object.hasOwn(job, '$job'))
      .map((job) => [job.jobName, job]),
  );
  const ran: string[] = [];

  while (true) {
    // now() stands still in a transaction, so jobs with an `at` need
    // clock_timestamp(). All other jobs of a transaction have the same run_at.
    // cmin is the number of the statement that added the job, so they run in
    // the order they were added.
    const row = await postgres.first<{
      id: string;
      job_name: string;
      args: unknown;
      no_args: boolean;
    }>(
      `SELECT id, job_name, args, args IS NULL AS no_args FROM ${name}
      WHERE failed_at IS NULL AND locked_by IS NULL
        AND run_at <= clock_timestamp()
      ORDER BY priority DESC, run_at, cmin::text::bigint
      LIMIT 1`,
    );
    if (!row) {
      return ran;
    }

    const job = jobsByName.get(row.job_name);
    if (!job) {
      throw new Error(`Unknown job: ${row.job_name}. Add it to \`jobs\`.`);
    }

    await requestContext.run(new Map(), async () => {
      setRequestContext(JOB_ID_CONTEXT_KEY, row.id);
      await job.execute(row.no_args ? undefined : row.args, jobContext ?? {});
    });

    // After the run, as in a worker: a job holds its key while it runs.
    await postgres.query(`DELETE FROM ${name} WHERE id = $1`, [row.id]);
    ran.push(row.job_name);
  }
}
