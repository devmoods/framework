// @vitest-environment happy-dom
import { ConfirmProvider, ToastProvider } from '@devmoods/ui';
import { act, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { clientRoot, createClient, FateClient } from 'react-fate';
import { MemoryRouter } from 'react-router';

import { MyTasksPage } from './MyTasksPage.js';

import * as api from '../api.js';

vi.mock('../session.js', () => ({
  useSession: () => ({ user: { id: 'me', name: 'Alex' } }),
}));

const viewer = {
  id: 'me',
  name: 'Alex',
  email: 'alex@example.com',
  openTasks: { items: [], pagination: { hasNext: false, hasPrevious: false } },
};
const keys = [
  { id: 'key', createdAt: '2026-06-01T12:00:00Z', lastUsedAt: null },
];

async function renderPage() {
  const pending = Promise.withResolvers<typeof viewer | null>();
  const fetchQuery = vi.fn(() => pending.promise);
  const client = createClient({
    roots: { viewer: clientRoot('User') },
    types: [
      { type: 'User', fields: { openTasks: { listOf: 'Task' } } },
      { type: 'Task', fields: { assignee: { type: 'User' } } },
    ],
    transport: { fetchById: async () => [], fetchQuery },
  });

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);

  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  await act(async () =>
    root.render(
      <MemoryRouter>
        <FateClient client={client}>
          <ToastProvider>
            <ConfirmProvider>
              <Suspense>
                <MyTasksPage />
              </Suspense>
            </ConfirmProvider>
          </ToastProvider>
        </FateClient>
      </MemoryRouter>,
    ),
  );

  return { container, fetchQuery, resolve: pending.resolve };
}

test('loads passkeys with the viewer and waits for the viewer to show them', async () => {
  const passkeys = Promise.withResolvers<typeof keys>();
  const get = vi.spyOn(api, 'api').mockReturnValue(passkeys.promise);

  const { container, resolve, fetchQuery } = await renderPage();

  expect(fetchQuery).toHaveBeenCalledTimes(1);
  expect(get.mock.calls[0]?.slice(0, 2)).toEqual(['GET', '/passkeys']);

  await act(async () => passkeys.resolve(keys));

  expect(container.textContent).not.toContain('not used yet');

  await act(async () => resolve(viewer));

  expect(container.textContent).toContain('not used yet');
  expect(get).toHaveBeenCalledTimes(1);
});

test('keeps the passkeys hidden if the viewer is signed out', async () => {
  vi.spyOn(api, 'api').mockResolvedValue(keys);
  const { container, resolve } = await renderPage();

  await act(async () => resolve(null));

  expect(container.textContent).not.toContain('Passkeys');
});

test('a failed passkey request can be retried without reloading the tasks', async () => {
  vi.spyOn(api, 'api')
    .mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValue(keys);
  const { container, resolve, fetchQuery } = await renderPage();

  await act(async () => resolve(viewer));

  expect(container.textContent).toContain('Nothing to do');
  expect(container.textContent).toContain('Could not load the passkeys');

  const retry = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent.trim() === 'Try again',
  );

  await act(async () => retry!.click());

  expect(container.textContent).toContain('not used yet');
  expect(fetchQuery).toHaveBeenCalledTimes(1);
});
