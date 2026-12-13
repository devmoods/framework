import { type SendEmailOptions } from '@devmoods/express-extras';

import { email, jobs } from './setup.js';

export const sendEmailJob = jobs.job(async function sendEmail(
  options: SendEmailOptions,
) {
  await email.send(options);
});
