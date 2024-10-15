import 'dotenv/config';

import * as appJobs from './jobs.js';
import { jobs } from './setup.js';
import {
  createFaktoryWorker,
  setGlobalLoggerContext,
  useJobId,
} from '../../dist/index.js';

setGlobalLoggerContext(() => ({
  jobId: useJobId(),
}));

const worker = await createFaktoryWorker({
  jobs: Object.values(appJobs),
  queueName: jobs.queueName,
});

await worker.start();
