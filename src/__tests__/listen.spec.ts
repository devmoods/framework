import * as http from 'node:http';
import { expect, test, vi } from 'vitest';

import { listen } from '../listen.js';

test('listen', async () => {
  // @ts-ignore
  fetch.disableMocks();

  const healthCheck = vi.fn();
  const onShutdown = vi.fn();

  const server = http.createServer((req, res) => {
    res.end();
  });

  await listen(server, { port: 1234, healthCheck, onShutdown });

  const response = await fetch('http://127.0.0.1:1234/health');
  expect(response.status).toEqual(200);
  expect(await response.json()).toContain({
    status: 'ok',
  });

  expect(healthCheck).toHaveBeenCalled();
});
