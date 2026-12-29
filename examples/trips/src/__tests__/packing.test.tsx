// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { ListGroupItem, ToastProvider } from '@devmoods/ui';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { PackingPage } from '../frontend/pages/PackingPage.js';
import { session } from '../frontend/session.js';
import { sync } from '../frontend/sync.js';

vi.mock('../frontend/hooks.js', () => ({
  useTripContext: () => ({ tripId: 'trip', members: [] }),
}));

vi.mock(import('@devmoods/ui'), async (importOriginal) => {
  const ui = await importOriginal();
  return { ...ui, ListGroupItem: vi.fn(ui.ListGroupItem) };
});

test('only the packed row renders again and Edit still opens the right item', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  session.set({ id: 'me', name: 'Ola', email: 'ola@example.com' });
  const container = document.createElement('div');
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    await sync.close();
    vi.unstubAllGlobals();
  });

  const item = {
    category: 'Safety',
    quantity: 1,
    packed: false,
    assigneeId: null,
  };
  await sync.mutate('trip', (tx) => {
    tx.insert('items', { ...item, id: 'map', name: 'Map' });
    tx.insert('items', { ...item, id: 'rope', name: 'Rope' });
  });
  await act(async () =>
    root.render(
      <ToastProvider>
        <PackingPage />
      </ToastProvider>,
    ),
  );

  expect(container.querySelector('.item')?.textContent).toBe('Map');

  vi.mocked(ListGroupItem).mockClear();

  await act(async () => {
    await sync.update('trip', 'items', 'map', { packed: true });
  });

  expect(container.querySelector('.item')?.textContent).toBe('Rope');
  expect(
    container.querySelector('.item[data-packed="true"]')?.textContent,
  ).toBe('Map');
  expect(ListGroupItem).toHaveBeenCalledTimes(1);

  const edit = container.querySelector<HTMLButtonElement>(
    '[aria-label="Edit Rope"]',
  )!;
  await act(async () => edit.click());

  expect(
    document.querySelector<HTMLInputElement>('[role="dialog"] input')?.value,
  ).toBe('Rope');
});
