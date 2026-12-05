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

test('built files are cached for good', async () => {
  const { url } = await createApp();
  const page = await (await fetch(`${url}/`, { headers: html })).text();
  const script = /src="(\/assets\/[^"]+)"/.exec(page)![1]!;
  const response = await fetch(`${url}${script}`);
  expect(response.status).toBe(200);
  expect(response.headers.get('cache-control')).toBe(
    'public, max-age=31536000, immutable',
  );
});

test('missing files and API routes are not pages', async () => {
  const { url } = await createApp();

  for (const path of ['/assets/missing.js', '/api/v1/missing']) {
    const response = await fetch(url + path, { headers: html });
    expect(response.status).toBe(404);
  }
});

test('the service worker has all files that the page uses', async () => {
  const { url } = await createApp();
  const get = async (path: string) => {
    const response = await fetch(url + path);
    expect(response.status).toBe(200);
    return response.text();
  };

  const page = await get('/');
  const worker = await get('/service-worker.js');
  const files = JSON.parse(
    /const files = (\[.*?\]);/s.exec(worker)![1]!,
  ) as string[];

  for (const [, file] of page.matchAll(/(?:src|href)="(\/[^"]+)"/g)) {
    expect(files).toContain(file);
  }
  for (const file of files) {
    await get(file);
  }
  expect(worker).not.toContain('__');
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
