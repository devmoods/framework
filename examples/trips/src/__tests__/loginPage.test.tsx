// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';

import { csrfFetch } from '../frontend/api.js';
import { LoginLinkPage, LoginPage } from '../frontend/pages/LoginPage.js';
import { sync } from '../frontend/sync.js';

afterAll(() => sync.close());

async function showLogin(path: string) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/login/:token" element={<LoginLinkPage />} />
          <Route path="/" element={<h1>Trips</h1>} />
        </Routes>
      </MemoryRouter>,
    ),
  );
  return container;
}

test('the email link gets the CSRF token early but waits for a click to log in', async () => {
  const requests: Request[] = [];
  const calls = () =>
    requests.map(({ method, url }) => `${method} ${new URL(url).pathname}`);

  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const request = new Request(input);
    const path = new URL(request.url).pathname;
    requests.push(request);
    if (path === '/api/v1/csrf') {
      return Response.json({ token: 'csrf' });
    }
    if (path === '/api/v1/auth/passwordless/login') {
      return Response.json({ token: 'access' }, { status: 201 });
    }
    if (path === '/api/v1/trips') {
      return Response.json([]);
    }
    return Response.json({ id: 'me', name: 'Ola', email: 'ola@example.com' });
  });

  const page = await showLogin('/login/link');

  expect(calls()).toEqual(['GET /api/v1/csrf']);

  await act(async () => page.querySelector('button')!.click());

  expect(calls()).toEqual([
    'GET /api/v1/csrf',
    'POST /api/v1/auth/passwordless/login',
    'GET /api/v1/trips',
    'GET /api/v1/auth/me',
  ]);

  const login = requests[1]!;

  expect(login.headers.get('X-CSRF-Token')).toBe('csrf');
  expect(await login.json()).toEqual({ type: 'token', token: 'link' });
  expect(page.textContent).toBe('Trips');
});

test('the email form opens even if the early request fails', async () => {
  const preload = vi
    .spyOn(csrfFetch, 'preloadToken')
    .mockRejectedValue(new TypeError('offline'));

  const page = await showLogin('/login');

  expect(preload).toHaveBeenCalledOnce();
  expect(page.textContent).toContain('Send code');
});

test('the login page skips the early request offline', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const preload = vi.spyOn(csrfFetch, 'preloadToken');

  await showLogin('/login');

  expect(preload).not.toHaveBeenCalled();
});
