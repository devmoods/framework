import {
  createFaktoryWorker,
  setGlobalLoggerContext,
  useJobId,
} from '@devmoods/express-extras';

import * as appJobs from './jobs.js';
import { jobs } from './setup.js';

setGlobalLoggerContext(() => ({
  jobId: useJobId(),
}));

const worker = await createFaktoryWorker({
  jobs: Object.values(appJobs),
  queueName: jobs.queueName,
});

await worker.start();
