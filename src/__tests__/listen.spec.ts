import * as http from 'node:http';
import { expect, test, vi } from 'vitest';

import { listen } from '../listen.js';

test('listen', async () => {
  // @ts-ignore
  fetch.disableMocks();

  let i = 0;
  const healthCheck = vi.fn().mockImplementation(() => {
    if (i++ > 0) {
      throw new Error();
    }
  });
  const onShutdown = vi.fn();

  const server = http.createServer((req, res) => {
    res.end();
  });

  await listen(server, { port: 1234, healthCheck, onShutdown });

  let response = await fetch('http://127.0.0.1:1234/health');
  expect(response.status).toEqual(200);
  expect(await response.json()).toContain({
    status: 'ok',
  });

  response = await fetch('http://127.0.0.1:1234/health');
  expect(response.status).toEqual(503);
  expect(await response.json()).toContain({
    status: 'error',
  });

  expect(healthCheck).toHaveBeenCalled();
});
