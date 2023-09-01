import { expect, test } from 'vitest';

import { createSlack } from '../slack.js';

test.skip('slack', async () => {
  const slack = createSlack();
  await slack.postMessage('Hello World');
});

test.skip('slack real', async () => {
  const data = { data: '12345' };
  // @ts-ignore
  globalThis.fetch.mockResponseOnce(JSON.stringify(data));

  const slack = createSlack({ dryRun: false });
  const response = await slack.postMessage('Hello World');
  expect(response).toEqual(data);
});

test.skip('slack error', async () => {
  const error = new Error('foo');
  // @ts-ignore
  globalThis.fetch.mockReject(error);

  const slack = createSlack({ dryRun: false });

  const post = () => slack.postMessage('Hello World');
  await expect(post()).rejects.toThrow(error);
});
