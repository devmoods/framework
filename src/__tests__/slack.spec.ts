import crypto from 'crypto';

import { createSlack } from '../slack';

// @ts-ignore
globalThis.crypto = crypto;

test('slack', async () => {
  const slack = createSlack();
  await slack.postMessage('Hello World');
});
