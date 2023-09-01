import { createFetch, delay } from '@devmoods/fetch';
import express from 'express';
import * as http from 'node:http';
import { afterEach, expect, test, vi } from 'vitest';

import { createExpressServer, stoppable } from '../listen.js';
import { waitForEvent } from '../utils.js';

afterEach(() => {
  vi.resetAllMocks();
  vi.clearAllMocks();
});

let port = 4500;
const getPort = () => {
  return port++;
};

test('createExpressServer', async () => {
  let i = 0;
  const healthCheck = vi.fn().mockImplementation(() => {
    if (i++ > 0) {
      throw new Error();
    }
  });
  const onShutdown = vi.fn();

  const port = getPort();
  const app = express();
  app.set('port', port);
  const server = createExpressServer(app, { onShutdown, healthCheck });
  server.start();

  let response = await fetch(`http://127.0.0.1:${port}/health`);
  expect(response.status).toEqual(200);
  expect(await response.json()).toContain({
    status: 'ok',
  });

  response = await fetch(`http://127.0.0.1:${port}/health`);
  expect(response.status).toEqual(503);
  expect(await response.json()).toContain({
    status: 'error',
  });

  expect(healthCheck).toHaveBeenCalled();
  await server.stop();
});

test('stoppable.close', async () => {
  const port = getPort();
  const server = stoppable(http.createServer((req, res) => res.end('hello')));

  server.listen(port);
  await waitForEvent(server, 'listening');

  const response = await fetch(`http://localhost:${port}`);
  expect(await response.text()).toEqual('hello');

  server.close();

  await expect(fetch(`http://localhost:${port}`)).rejects.toThrow();

  expect(server.inspect()).toEqual({
    sockets: 1,
  });
});

test('stoppable.stop()', async () => {
  const onRequestHeadersReceived = vi.fn();
  const port = getPort();

  const server = stoppable(
    http.createServer((req, res) => {
      onRequestHeadersReceived(req.headers);
      setTimeout(() => res.end('hello'), 200);
    }),
  );

  server.listen(port);
  await waitForEvent(server, 'listening');

  const response = await fetch(`http://localhost:${port}`);

  expect(server.inspect()).toEqual({ sockets: 1 });
  expect(await response.text()).toEqual('hello');
  expect(onRequestHeadersReceived).toHaveBeenCalledWith(
    expect.objectContaining({ connection: 'keep-alive' }),
  );

  const gracefully = await server.stop();

  await expect(fetch(`http://localhost:${port}`)).rejects.toThrow();

  expect(gracefully).toEqual(true);
  expect(server.inspect()).toEqual({ sockets: 0 });
});

test('stoppable stop error', async () => {
  const onRequestHeadersReceived = vi.fn();
  const port = getPort();

  const server = stoppable(
    http.createServer((req, res) => {
      onRequestHeadersReceived(req.headers);
      setTimeout(() => res.end('hello'), 200);
    }),
  );

  server.listen(port);
  // @ts-ignore
  vi.spyOn(server, 'close').mockImplementation((callback) => {
    callback?.(new Error('Failed to close'));
  });

  await expect(server.stop()).rejects.toThrow();
});

test('stoppable no pending', async () => {
  const port = getPort();

  const server = stoppable(
    http.createServer((req, res) => {
      setTimeout(() => res.end('hello'), 500);
    }),
    1000,
  );

  server.listen(port);
  await waitForEvent(server, 'listening');

  await Promise.all([
    fetch(`http://localhost:${port}`),
    delay(100).then(() => server.stop()),
    fetch(`http://localhost:${port}`),
  ]);
});

test('stoppable kill ongoing requests', async () => {
  const port = getPort();

  const server = stoppable(
    http.createServer((req, res) => {
      setTimeout(() => res.end('hello'), 500);
    }),
    10,
  );

  server.listen(port);
  await waitForEvent(server, 'listening');

  const [, gracefully] = await Promise.allSettled([
    fetch(`http://localhost:${port}`),
    delay(100).then(() => server.stop()),
    fetch(`http://localhost:${port}`),
  ]);

  expect(gracefully.status).toEqual('fulfilled');
  expect((gracefully as PromiseFulfilledResult<boolean>).value).toEqual(false);
});

test('stoppable.express', async () => {
  const app = express();
  app.set('port', getPort());

  const fetch = createFetch({
    getRootUrl: () => `http://localhost:${app.get('port')}`,
  });

  const server = createExpressServer(app);
  server.start();

  const response = await fetch('/health');
  expect(response.jsonData).toContain({ status: 'ok' });

  await server.stop();

  await expect(fetch('/health')).rejects.toThrow();
});

test('graceful shutdown', async () => {
  const app = express();
  app.set('port', getPort());

  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });

  const fetch = createFetch({
    getRootUrl: () => `http://localhost:${app.get('port')}`,
  });

  const onShutdown = vi.fn();
  const server = createExpressServer(app, { onShutdown });
  server.start();

  const response = await fetch('/health');
  expect(response.jsonData).toContain({ status: 'ok' });

  await expect(
    Promise.all([server.terminate(), server.terminate(), fetch('/health')]),
  ).rejects.toThrow('process.exit(1)');
  await expect(fetch('/health')).rejects.toThrow();
  expect(onShutdown).toHaveBeenCalled();
});
