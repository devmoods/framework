/**
 * What check-postgres-traces.ts and check-redis-traces.ts share: they read
 * the traces of a backend in a test, and find what the model needs to know
 * before the run, and what it can not check. See README.md.
 */
import { bool, int, type TraceEvent } from '../lib/traces.ts';

/** `JobWorkerTraceState` in jobs.ts. */
export interface CodeWorker {
  worker: number;
  running: boolean;
  phase: string;
  timer: string;
  jobsChanged: boolean;
  listening: boolean;
  inFlight: number;
}

export interface ClaimedJob {
  run: number;
  job: string;
  attempts: number;
  registered: boolean;
  claimedAt: number;
  leaseEnds: number;
  /** Set by `trimJobs()`, see `leasesOver()`. */
  leaseOver?: boolean;
}

export interface JobsEvent extends TraceEvent {
  trace: number;
  worker?: number;
  queues?: string[];
  concurrency?: number;
  job?: string | ClaimedJob | null;
  jobs?: ClaimedJob[] | string[];
  keyed?: boolean;
  scheduled?: boolean;
  queue?: string;
  jobName?: string;
  retry?: number;
  added?: boolean;
  run?: number;
  threw?: boolean;
  permanent?: boolean;
  renewed?: boolean;
  leaseEnds?: number;
  outcome?: string;
  applied?: boolean;
  limit?: number;
  sleeps?: boolean;
  now?: boolean;
  id?: string;
  count?: number;
  moved?: number;
  all?: boolean;
  reason?: string;
  state: { workers: CodeWorker[] };
}

/** What the run of a trace needs, and why it can not be checked. */
export interface Analysis {
  skip: string | null;
  /** Code worker -> model worker. */
  workers: Map<number, number>;
  concurrency: number;
  retries: number;
  /** The kept `enqueue` events, in order: the number of each is its job. */
  enqueues: JobsEvent[];
  /** Job id -> the jobs with it. */
  jobsOf: Map<string, number[]>;
  /** `${worker}:${run}` -> the id of the run in the model. */
  runs: Map<string, number>;
}

const STEPS_WITH_QUEUE = new Set([
  'enqueue',
  'publish',
  'retryFailed',
  'deleteFailed',
]);

const analyses = new WeakMap<JobsEvent[], Analysis>();

export function analysis(events: JobsEvent[]): Analysis {
  return analyses.get(events)!;
}

/** The claimed jobs of an event: `jobs` (Postgres) or `job` (Redis). */
export function claimedJobs(event: JobsEvent): ClaimedJob[] {
  if (event.step !== 'claimed') {
    return [];
  }
  if (Array.isArray(event.jobs)) {
    return event.jobs as ClaimedJob[];
  }
  return event.job && typeof event.job === 'object' ? [event.job] : [];
}

/**
 * The events the model checks, and what it needs to know about them. The
 * events of jobs in queues no worker of the trace has are left out, as the
 * model has one queue. A heartbeat that returned after its run ended is
 * left out too: it ran before the end, or found no lease, and changes
 * nothing then.
 */
export function trimJobs(
  events: JobsEvent[],
  { oneQueue }: { oneQueue: boolean },
): JobsEvent[] {
  const result: Analysis = {
    skip: null,
    workers: new Map(),
    concurrency: 1,
    retries: 25,
    enqueues: [],
    jobsOf: new Map(),
    runs: new Map(),
  };
  const done = (kept: JobsEvent[], skip: string | null) => {
    result.skip = skip;
    analyses.set(kept, result);
    return kept;
  };

  const outOfModel = events.find((event) => event.step === 'outOfModel');
  if (outOfModel) {
    return done(events, `out of the model: ${String(outOfModel.reason)}`);
  }

  // The workers, and their queues
  let queues: string | undefined;

  for (const event of events) {
    if (event.step !== 'start') {
      continue;
    }
    const worker = int(event.worker, 'a worker');
    const these = [...new Set(event.queues)].sort();
    if (oneQueue && these.length !== 1) {
      return done(events, 'a worker with more than one queue');
    }
    if (queues !== undefined && queues !== JSON.stringify(these)) {
      return done(events, 'workers with other queues');
    }
    queues = JSON.stringify(these);
    if (
      result.workers.size > 0 &&
      result.concurrency !== int(event.concurrency)
    ) {
      return done(events, 'workers with another concurrency');
    }
    result.concurrency = int(event.concurrency);
    if (!result.workers.has(worker)) {
      result.workers.set(worker, result.workers.size);
    }
  }
  const workerQueues =
    queues === undefined ? undefined : new Set(JSON.parse(queues) as string[]);
  const known = (worker: unknown) => result.workers.has(int(worker));

  for (const event of events) {
    if (
      (event.worker !== undefined && !known(event.worker)) ||
      event.state.workers.some(({ worker }) => !known(worker))
    ) {
      return done(events, 'a worker of another test');
    }
  }

  // The events of jobs in the queues of the workers
  let kept = events.filter(
    (event) =>
      !STEPS_WITH_QUEUE.has(event.step) ||
      event.queue === undefined ||
      workerQueues === undefined ||
      workerQueues.has(event.queue),
  );
  const keptJobs = new Set(
    kept.filter((event) => event.step === 'enqueue').map((e) => e.job),
  );
  const leftOut = events.filter(
    (event) => event.step === 'enqueue' && !kept.includes(event),
  );
  if (leftOut.some((event) => keptJobs.has(event.job))) {
    return done(events, 'a job id in a queue of the workers and in another');
  }

  // A claim can return before the commit of the job it took, in the trace:
  // the job was added before the claim ran.
  for (let i = 0; i < kept.length; i++) {
    for (const { job } of claimedJobs(kept[i])) {
      const j = kept.findIndex(
        (event) => event.step === 'enqueue' && event.job === job,
      );
      if (j > i) {
        const [enqueue] = kept.splice(j, 1);
        kept.splice(i, 0, enqueue);
        i++;
      }
    }
  }

  // The jobs
  const keyed = new Set<string>();
  const retries = new Set<number>();

  for (const event of kept) {
    if (event.step !== 'enqueue') {
      continue;
    }
    const job = String(event.job);
    const number = result.enqueues.length;
    result.enqueues.push(event);
    if (event.added) {
      result.jobsOf.set(job, [...(result.jobsOf.get(job) ?? []), number]);
    }
    if (bool(event.keyed) === 'true') {
      keyed.add(job);
    }
    retries.add(int(event.retry, 'a retry count'));
  }
  if (keyed.size > 1) {
    return done(kept, 'jobs with more than one key');
  }
  if (retries.size > 1) {
    return done(kept, 'jobs with other retry counts');
  }
  result.retries = [...retries][0] ?? 25;
  if (kept.some((event) => event.step === 'deleteFailed' && !event.all)) {
    return done(kept, 'deleteFailedJobs() with before');
  }

  // The runs: the model numbers them with the first free id
  const used = new Set<number>();
  const ended = new Set<string>();
  const firstFree = () => {
    let id = 0;

    while (used.has(id)) {
      id++;
    }
    return id;
  };
  kept = kept.filter((event) => {
    const key = `${String(event.worker)}:${String(event.run)}`;
    if (event.step === 'claimed') {
      for (const { run, job, registered } of claimedJobs(event)) {
        if (!result.jobsOf.has(job)) {
          result.skip ??= 'a job the trace did not add';
        }
        if (!registered) {
          result.skip ??= 'a job the worker does not have';
        }
        const id = firstFree();
        used.add(id);
        result.runs.set(`${String(event.worker)}:${run}`, id);
      }
      return true;
    }
    if (event.run === undefined) {
      return true;
    }
    if (ended.has(key)) {
      return false;
    }
    const id = result.runs.get(key);
    if (id === undefined) {
      result.skip ??= 'a run of another test';
      return true;
    }
    if (event.step === 'finish') {
      ended.add(key);
      used.delete(id);
    }
    return true;
  });
  leasesOver(kept);
  return done(kept, result.skip);
}

/** A time in ms since the epoch. */
function time(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Not a time: ${JSON.stringify(value)}`);
  }
  return value;
}

/**
 * Sets `leaseOver` on each claimed job: whether the lease that a run of the
 * trace took last on the job, with its claim or a heartbeat that renewed it,
 * had ended when the claim took the job. Or there was none, or the run ended
 * the job. The code gives when a lease ends or earlier (`leaseEnds`), and
 * when the claim took the job or later (`claimedAt`), so a claim that takes
 * a job whose lease has not ended fails the check. The model does not have
 * time.
 */
function leasesOver(events: JobsEvent[]) {
  const leases = new Map<string, { run: string; ends: number }>();
  const jobOfRun = new Map<string, string>();

  for (const event of events) {
    if (event.step === 'claimed') {
      for (const claimed of claimedJobs(event)) {
        const lease = leases.get(claimed.job);
        claimed.leaseOver =
          lease === undefined || lease.ends <= time(claimed.claimedAt);
        const run = `${String(event.worker)}:${claimed.run}`;
        leases.set(claimed.job, { run, ends: time(claimed.leaseEnds) });
        jobOfRun.set(run, claimed.job);
      }
      continue;
    }
    const run = `${String(event.worker)}:${String(event.run)}`;
    const job = jobOfRun.get(run);
    const lease = job === undefined ? undefined : leases.get(job);
    if (lease?.run !== run) {
      continue;
    }
    if (event.step === 'heartbeat' && event.renewed) {
      lease.ends = time(event.leaseEnds);
    } else if (event.step === 'finish' && event.applied) {
      leases.delete(job!);
    }
  }
}

/** `stepCheck`: the workers of the code, by their number in the model. */
export function quintCodeState(event: JobsEvent, a: Analysis): string {
  const workers = event.state.workers.map(
    (worker) =>
      `${a.workers.get(worker.worker)!} -> { ${[
        `running: ${bool(worker.running)}`,
        `phase: ${quintString(worker.phase)}`,
        `timer: ${quintString(worker.timer)}`,
        `jobsChanged: ${bool(worker.jobsChanged)}`,
        `listening: ${bool(worker.listening)}`,
        `inFlight: ${int(worker.inFlight)}`,
      ].join(', ')} }`,
  );
  return `{ workers: Map(${workers.join(', ')}) }`;
}

export function quintString(value: unknown): string {
  if (typeof value !== 'string' || !/^\w+$/.test(value)) {
    throw new Error(`Not a name: ${JSON.stringify(value)}`);
  }
  return `"${value}"`;
}

export const set = (values: number[]) => `Set(${values.join(', ')})`;

/** The steps of a worker that both models have. */
export function workerStep(event: JobsEvent, a: Analysis): string | null {
  const w = () => a.workers.get(int(event.worker, 'a worker'))!;
  const run = () => a.runs.get(`${String(event.worker)}:${String(event.run)}`)!;
  switch (event.step) {
    case 'start':
      return `stepStart(${w()})`;
    case 'stop':
      return `stepStop(${w()})`;
    case 'full':
      return `stepFull(${w()})`;
    case 'claimStart':
      return `stepClaimStart(${w()})`;
    case 'loopFails':
      return `stepLoopFails(${w()})`;
    case 'timerFires':
      return `stepTimerFires(${w()})`;
    case 'deliver':
      return `stepDeliver(${w()})`;
    case 'listenUp':
      return `stepListenUp(${w()})`;
    case 'listenFails':
      return `stepListenFails(${w()})`;
    case 'jobReturns':
      // The original bug fixtures predate PermanentJobError.
      return `stepJobReturns(${run()}, ${bool(event.threw)}, ${bool(event.permanent ?? false)})`;
    case 'heartbeat':
      return `stepHeartbeat(${run()}, ${bool(event.renewed)})`;
    case 'finish':
      return `stepFinish(${run()}, ${quintString(event.outcome)}, ${bool(event.applied)})`;
    case 'enqueue':
      return `stepEnqueue(${bool(event.keyed)}, ${bool(event.scheduled)}, ${bool(event.added)})`;
    default:
      return null;
  }
}
