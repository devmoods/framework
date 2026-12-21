import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { createSlack } from '../slack.js';

test('slack', async () => {
  const slack = createSlack();
  await slack.postMessage('Hello World');
});

test('slack real', async () => {
  const data = { data: '12345' };

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  });

  server.listen(0);
  const port = (server.address() as AddressInfo).port;

  const slack = createSlack({
    dryRun: false,
    webhookUrl: `http://localhost:${port}`,
  });

  const response = await slack.postMessage('Hello World');

  expect(response).toEqual(data);
});

test('slack error', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end();
  });

  server.listen(0);
  const port = (server.address() as AddressInfo).port;

  const slack = createSlack({
    dryRun: false,
    webhookUrl: `http://localhost:${port}`,
  });

  const post = () => slack.postMessage('Hello World');

  await expect(post()).rejects.toThrow('500 Internal Server Error');
});

test('slack throws clearly when webhookUrl is missing and dryRun is false', async () => {
  const slack = createSlack({ dryRun: false, webhookUrl: '' });

  await expect(slack.postMessage('Hello World')).rejects.toThrow(
    'Slack: missing webhook URL',
  );
});
