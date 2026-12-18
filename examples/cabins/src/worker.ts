import {
  createJobWorker,
  getLogger,
  setGlobalLoggerContext,
  useJobId,
} from '@devmoods/express-extras';

import * as appJobs from './api/jobs.js';
import { jobs } from './api/setup.js';

setGlobalLoggerContext(() => ({
  jobId: useJobId(),
}));

const worker = createJobWorker({
  backend: jobs.backend,
  jobs: Object.values(appJobs),
  queues: jobs.queues,
});

try {
  await worker.start();
} catch (error) {
  // Through the logger, so it reaches Sentry. exitCode, not exit(), so the
  // log can be sent before the process ends.
  getLogger('worker').error(error, 'worker failed to start');
  process.exitCode = 1;
}
