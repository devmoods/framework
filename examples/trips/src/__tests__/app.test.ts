import { runInNewContext } from 'node:vm';

import { createApp } from './utils.js';

// These need `pnpm run build`.

const html = { Accept: 'text/html' };

test('all pages are the same file, and it is not cached', async () => {
  const { url } = await createApp();

  for (const path of ['/', '/trips/1', '/join/token']) {
    const response = await fetch(url + path, { headers: html });

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-cache');
    // Absolute, or the files are not found from /trips/1
    expect(await response.text()).toContain('src="/assets/');
  }
});

test('missing files and API routes are not pages', async () => {
  const { url } = await createApp();

  for (const path of ['/assets/missing.js', '/api/v1/missing']) {
    const response = await fetch(url + path, { headers: html });

    expect(response.status).toBe(404);
  }
});

/** Run the built worker with a cache that records the install requests. */
async function serviceWorker(url: string) {
  const response = await fetch(`${url}/service-worker.js`);
  const script = await response.text();
  const self = Object.assign(new EventTarget(), { skipWaiting: vi.fn() });
  const addAll = vi
    .fn<(requests: Request[]) => Promise<void>>()
    .mockResolvedValue();

  expect(response.status).toBe(200);
  expect(script).not.toContain('__');

  runInNewContext(script, {
    self,
    caches: { open: async () => ({ addAll }) },
    Request: class extends Request {
      constructor(file: string, init?: RequestInit) {
        super(new URL(file, url), init);
      }
    },
  });

  function install() {
    const waitUntil = vi.fn<(task: Promise<void>) => void>();
    self.dispatchEvent(Object.assign(new Event('install'), { waitUntil }));
    return waitUntil.mock.calls[0]![0];
  }

  return { install, addAll, skipWaiting: self.skipWaiting };
}

test('the service worker reuses only immutable files from the HTTP cache', async () => {
  const { url } = await createApp();
  const response = await fetch(url);
  const page = await response.text();
  const { install, addAll, skipWaiting } = await serviceWorker(url);

  await install();

  const [requests] = addAll.mock.calls[0]!;
  const files = requests.map((request) => new URL(request.url).pathname);

  expect(response.status).toBe(200);
  expect(skipWaiting).toHaveBeenCalledOnce();
  expect(files).toContain('/index.html');

  for (const [, file] of page.matchAll(/(?:src|href)="(\/[^"]+)"/g)) {
    expect(files).toContain(file);
  }
  for (const request of requests) {
    const file = await fetch(request);
    const immutable = file.headers.get('cache-control')?.includes('immutable');
    await file.arrayBuffer();

    expect(file.status).toBe(200);
    expect(request.cache, request.url).toBe(immutable ? 'default' : 'reload');
  }
});

test('the service worker waits for a complete cache before taking over', async () => {
  const { url } = await createApp();
  const { install, addAll, skipWaiting } = await serviceWorker(url);
  const error = new Error('Offline');
  addAll.mockRejectedValueOnce(error);

  await expect(install()).rejects.toBe(error);
  expect(skipWaiting).not.toHaveBeenCalled();
});

test.each(['ready', 'live'])('GET /health/%s', async (type) => {
  const { url } = await createApp();

  expect((await fetch(`${url}/health/${type}`)).status).toBe(200);
});

test('a CSRF cookie that is not valid any more is replaced', async () => {
  const { url } = await createApp();

  const response = await fetch(`${url}/api/v1/csrf`, {
    headers: { Cookie: 'devmoods.x-csrf-token=old|cookie' },
  });

  expect(response.status).toBe(200);

  const { token } = (await response.json()) as { token: string };

  expect(response.headers.get('set-cookie')).toContain(token);
});
