/* eslint-disable react-hooks/rules-of-hooks */

import 'dotenv/config';

import * as crypto from 'node:crypto';

import {
  createFaktoryWorker,
  setGlobalLoggerContext,
  useJobId,
} from '../src/index.js';
import * as appJobs from './jobs.js';
import { jobs, sentry } from './setup.js';

try {
  // @ts-ignore
  globalThis.crypto = crypto;
} catch (e) {
  // empty
}

sentry.init(null);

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
