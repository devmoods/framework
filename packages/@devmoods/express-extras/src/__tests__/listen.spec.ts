import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { createFetch, delay } from '@devmoods/fetch';
import express from 'express';

import { createExpressServer, impress, stoppable } from '../listen.js';
import { waitForEvent } from '../utils.js';
import { createTestClient } from '../vitest/testClient.js';

test('impress()', async () => {
  const app = impress(express());
  await app.start();
  await app.stop();
});

test.each([true, false])('impress() options', async (trustProxy) => {
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    return code as never;
  });

  const onStart = vi.fn();
  const beforeShutdown = vi.fn();
  const onShutdown = vi.fn();
  const healthCheck = vi.fn();

  const app = impress(express(), {
    trustProxy,
    onStart,
    beforeShutdown,
    onShutdown,
    healthCheck,
  });

  await using client = await createTestClient(app);

  await app.start();
  await client.get('/health');
  await app.terminate();

  expect(onStart).toHaveBeenCalled();
  expect(beforeShutdown).toHaveBeenCalled();
  expect(onShutdown).toHaveBeenCalled();
  expect(healthCheck).toHaveBeenCalled();

  expect(app.get('trust proxy')).toEqual(trustProxy);
});

test('createExpressServer', async () => {
  let i = 0;
  const healthCheck = vi.fn().mockImplementation(() => {
    if (i++ > 2) {
      throw new Error();
    }
  });
  const onShutdown = vi.fn();

  const app = express();
  const server = createExpressServer(app, { onShutdown, healthCheck });
  await server.start();

  let response = await fetch(`http://127.0.0.1:${server.port}/health`);
  expect(response.status).toEqual(200);
  expect(await response.json()).toMatchObject({
    status: 'ok',
  });

  response = await fetch(`http://127.0.0.1:${server.port}/health?type=live`);
  expect(response.status).toEqual(200);
  expect(await response.json()).toMatchObject({
    status: 'ok',
    type: 'live',
  });

  response = await fetch(`http://127.0.0.1:${server.port}/health?type=ready`);
  expect(response.status).toEqual(200);
  expect(await response.json()).toMatchObject({
    status: 'ok',
    type: 'ready',
  });

  response = await fetch(`http://127.0.0.1:${server.port}/health?type=unknown`);
  expect(response.status).toEqual(400);

  response = await fetch(`http://127.0.0.1:${server.port}/health`);
  expect(response.status).toEqual(503);
  expect(await response.json()).toMatchObject({
    status: 'error',
  });

  expect(healthCheck).toHaveBeenCalled();
  await server.stop();
});

test('stoppable.close', async () => {
  const server = http.createServer((req, res) => res.end('hello'));
  stoppable(server);

  server.listen(0);
  await waitForEvent(server, 'listening');
  const port = (server.address() as AddressInfo).port;

  const response = await fetch(`http://localhost:${port}`);
  expect(await response.text()).toEqual('hello');

  server.close();

  await expect(fetch(`http://localhost:${port}`)).rejects.toThrow();
});

test('stoppable.stop()', async () => {
  const onRequestHeadersReceived = vi.fn();

  const server = http.createServer((req, res) => {
    onRequestHeadersReceived(req.headers);
    setTimeout(() => res.end('hello'), 200);
  });

  const ctl = stoppable(server);

  server.listen(0);
  await waitForEvent(server, 'listening');
  const port = (server.address() as AddressInfo).port;

  const response = await fetch(`http://localhost:${port}`);

  expect(ctl.inspect()).toEqual({ sockets: 1 });
  expect(await response.text()).toEqual('hello');
  expect(onRequestHeadersReceived).toHaveBeenCalledWith(
    expect.objectContaining({ connection: 'keep-alive' }),
  );

  const gracefully = await ctl.stop();

  await expect(fetch(`http://localhost:${port}`)).rejects.toThrow();

  expect(gracefully).toEqual(true);
  expect(ctl.inspect()).toEqual({ sockets: 0 });
});

test('stoppable stop error', async () => {
  const onRequestHeadersReceived = vi.fn();

  const server = http.createServer((req, res) => {
    onRequestHeadersReceived(req.headers);
    setTimeout(() => res.end('hello'), 200);
  });

  /* c8 ignore next 5 */
  const ctl = stoppable(server);

  server.listen(0);
  // @ts-expect-error issues with mock
  vi.spyOn(server, 'close').mockImplementation((callback) => {
    callback?.(new Error('Failed to close'));
  });

  await expect(ctl.stop()).rejects.toThrow();
});

test('stoppable no pending', async () => {
  const server = http.createServer((req, res) => {
    setTimeout(() => res.end('hello'), 500);
  });
  const ctl = stoppable(server, 1000);

  server.listen(0);
  await waitForEvent(server, 'listening');
  const port = (server.address() as AddressInfo).port;

  await Promise.all([
    fetch(`http://localhost:${port}`),
    delay(100).then(() => ctl.stop()),
    fetch(`http://localhost:${port}`),
  ]);
});

test('stoppable kill ongoing requests', async () => {
  const server = http.createServer((req, res) => {
    setTimeout(() => res.end('hello'), 500);
  });

  const ctl = stoppable(server, 10);

  server.listen(0);
  await waitForEvent(server, 'listening');
  const port = (server.address() as AddressInfo).port;

  const [, gracefully] = await Promise.allSettled([
    fetch(`http://localhost:${port}`),
    delay(100).then(() => ctl.stop()),
    fetch(`http://localhost:${port}`),
  ]);

  expect(gracefully.status).toEqual('fulfilled');
  expect((gracefully as PromiseFulfilledResult<boolean>).value).toEqual(false);
});

test('stoppable.express', async () => {
  const app = express();

  const server = createExpressServer(app);
  await server.start();

  const fetch = createFetch({
    getRootUrl: () => `http://localhost:${server.port}`,
  });

  const response = await fetch('/health');
  expect(response.jsonData).toMatchObject({ status: 'ok' });

  await server.stop();

  await expect(fetch('/health')).rejects.toThrow();
});

test('graceful shutdown', async () => {
  const app = express();

  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });

  const beforeShutdown = vi.fn();
  const onShutdown = vi.fn();
  const server = createExpressServer(app, { beforeShutdown, onShutdown });
  await server.start();

  const fetch = createFetch({
    getRootUrl: () => `http://localhost:${server.port}`,
  });

  const response = await fetch('/health');
  expect(response.jsonData).toMatchObject({ status: 'ok' });

  await expect(
    Promise.all([server.terminate(), server.terminate(), fetch('/health')]),
  ).rejects.toThrow('process.exit(1)');
  await expect(fetch('/health')).rejects.toThrow();
  expect(beforeShutdown).toHaveBeenCalled();
  expect(onShutdown).toHaveBeenCalled();
});
