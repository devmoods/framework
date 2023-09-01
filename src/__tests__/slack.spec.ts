import * as http from 'node:http';
import { expect, test } from 'vitest';

import { createSlack } from '../slack.js';

let port = 3000;
const getPort = () => {
  return port++;
};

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

  const port = getPort();

  server.listen(port);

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

  const port = getPort();
  server.listen(port);

  const slack = createSlack({
    dryRun: false,
    webhookUrl: `http://localhost:${port}`,
  });

  const post = () => slack.postMessage('Hello World');
  await expect(post()).rejects.toThrow('500 Internal Server Error');
});
