-- postgresJobsTableSql() from @devmoods/express-extras

create table "express_extras_jobs" (
  id text primary key,
  queue text not null,
  job_name text not null,
  -- null when the job has no arguments
  args jsonb,
  priority double precision not null default 0,
  run_at timestamptz not null default now(),
  -- failed runs so far
  attempts integer not null default 0,
  max_retries integer not null default 25,
  -- the worker that runs the job, until locked_until
  locked_by uuid,
  locked_until timestamptz,
  failed_at timestamptz,
  last_error text,
  created_at timestamptz not null default now()
);

-- Jobs to take, highest priority first.
create index "express_extras_jobs_due" on "express_extras_jobs" (queue, priority desc, run_at) where failed_at is null;
-- When an idle worker must look again: the next job that waits, or lease that ends.
create index "express_extras_jobs_waiting" on "express_extras_jobs" (queue, run_at) where failed_at is null and locked_by is null;
create index "express_extras_jobs_running" on "express_extras_jobs" (queue, locked_until) where locked_by is not null;

-- ROLLBACK --

drop table "express_extras_jobs";
