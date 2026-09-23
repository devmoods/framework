import {
  createJobWorker,
  setGlobalLoggerContext,
  useJobId,
} from '@devmoods/express-extras';

import * as appJobs from './api/jobs.js';
import { jobs } from './api/setup.js';

setGlobalLoggerContext(() => ({
  jobId: useJobId(),
}));

const worker = await createJobWorker({
  backend: jobs.backend,
  jobs: Object.values(appJobs),
  queues: jobs.queues,
});

await worker.start();
