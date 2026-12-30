// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { ListGroupItem, ToastProvider } from '@devmoods/ui';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { ExpensesPage } from '../frontend/pages/ExpensesPage.js';
import { session } from '../frontend/session.js';
import { sync } from '../frontend/sync.js';

vi.mock('../frontend/hooks.js', () => ({
  useTripContext: () => ({
    tripId: 'trip',
    members: [
      { id: 'me', name: 'Ola' },
      { id: 'kari', name: 'Kari' },
    ],
  }),
}));

vi.mock(import('@devmoods/ui'), async (importOriginal) => {
  const ui = await importOriginal();
  return { ...ui, ListGroupItem: vi.fn(ui.ListGroupItem) };
});

test('only the moved expense renders again and Edit opens the latest split', async () => {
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

  const expense = {
    amount: 5000,
    paidById: 'me',
    sharedBy: ['me'],
    spentOn: '2026-07-01',
  };
  await sync.mutate('trip', (tx) => {
    tx.insert('expenses', { ...expense, id: 'bus', title: 'Bus' });
    tx.insert('expenses', { ...expense, id: 'food', title: 'Lunch' });
  });
  await act(async () =>
    root.render(
      <ToastProvider>
        <ExpensesPage />
      </ToastProvider>,
    ),
  );

  const first = () => container.querySelector('li')?.textContent;

  expect(first()).toContain('Bus');

  vi.mocked(ListGroupItem).mockClear();

  await act(async () => {
    await sync.update('trip', 'expenses', 'food', { spentOn: '2026-07-02' });
  });

  expect(first()).toContain('Lunch');
  expect(first()).toContain('You paid, 2 Jul');
  expect(ListGroupItem).toHaveBeenCalledTimes(1);

  await act(async () => {
    await sync.update('trip', 'expenses', 'food', { sharedBy: ['kari'] });
  });

  expect(container.textContent).toContain('Kari → You');

  const edit = container.querySelector<HTMLButtonElement>(
    '[aria-label="Edit Lunch"]',
  )!;
  await act(async () => edit.click());

  expect(
    document.querySelector<HTMLInputElement>(
      '[role="dialog"] input[value="kari"]',
    )?.checked,
  ).toBe(true);
});
