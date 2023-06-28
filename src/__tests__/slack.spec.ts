import * as crypto from 'node:crypto';

import { test } from 'vitest';

import { createSlack } from '../slack.js';

// @ts-ignore
globalThis.crypto = crypto;

test('slack', async () => {
  const slack = createSlack();
  await slack.postMessage('Hello World');
});
