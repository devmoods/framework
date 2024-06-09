import 'dotenv/config';
import './instrument.js';

import * as appJobs from './jobs.js';
import { jobs } from './setup.js';
import {
  createFaktoryWorker,
  setGlobalLoggerContext,
  useJobId,
} from '../src/index.js';

setGlobalLoggerContext(function getContext() {
  return {
    app: 'example-worker',
    jobId: useJobId(),
  };
});

createFaktoryWorker({
  jobs: Object.values(appJobs),
  queueName: jobs.queueName,
}).then((worker) => worker.start());
