// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import * as api from './api.js';
import { App } from './App.js';

const pages = Promise.withResolvers<void>();

vi.mock('./LoggedIn.js', async () => {
  await pages.promise;
  return { LoggedIn: () => <p>Signed in</p> };
});

test('starts the token request before it knows who is logged in', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const session = Promise.withResolvers<unknown>();
  vi.spyOn(api, 'api').mockReturnValue(session.promise);
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockRejectedValue(new TypeError('offline'));
  vi.stubGlobal('fetch', fetch);

  const container = document.createElement('div');
  const root = createRoot(container);

  onTestFinished(async () => {
    pages.resolve();
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  await act(async () => root.render(<App />));

  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/api/v1/csrf']);

  // A failed preload must not stop the login or the script.
  await act(async () => session.resolve({ id: 'me', name: 'Ola' }));
  await act(async () => {
    pages.resolve();
    await vi.dynamicImportSettled();
  });

  expect(container.textContent).toContain('Signed in');
});
