import {
  attachSentryClientToLoggers,
  createEmail,
  createJobs,
  createPostgres,
  createRedis,
  createSentry,
  createSlack,
  getLogger,
} from '../src/index.js';

const logger = getLogger();

export const sentry = createSentry();

attachSentryClientToLoggers(sentry.client);

export const email = createEmail({
  host: process.env.EMAIL_HOST,
  user: process.env.EMAIL_USER,
  pass: process.env.EMAIL_PASS,
  senderName: process.env.EMAIL_SENDER_NAME || '',
  senderAddress: process.env.EMAIL_SENDER_ADDRESS || '',
});

export const postgres = createPostgres({
  onError: (err) => {
    logger.error(err);
    sentry.client.captureException(err);
  },
});

export const redis = createRedis({
  onError: (err) => {
    logger.error(err);
    sentry.client.captureException(err);
  },
});

export const slack = createSlack();

export const jobs = createJobs({ queueName: 'example' });
