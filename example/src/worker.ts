import {
  createFaktoryWorker,
  setGlobalLoggerContext,
  useJobId,
} from '@devmoods/express-extras';

import * as appJobs from './api/jobs.js';
import { jobs } from './api/setup.js';

setGlobalLoggerContext(() => ({
  jobId: useJobId(),
}));

const worker = await createFaktoryWorker({
  jobs: Object.values(appJobs),
  queueName: jobs.queueName,
});

await worker.start();
