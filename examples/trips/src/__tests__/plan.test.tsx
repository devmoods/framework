// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { ListGroupItem, ToastProvider } from '@devmoods/ui';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { PlanPage } from '../frontend/pages/PlanPage.js';
import { session } from '../frontend/session.js';
import { sync } from '../frontend/sync.js';

vi.mock('../frontend/hooks.js', () => ({
  useTripContext: () => ({
    tripId: 'trip',
    row: { startsOn: '2026-07-01', endsOn: '2026-07-02' },
  }),
}));

vi.mock(import('@devmoods/ui'), async (importOriginal) => {
  const ui = await importOriginal();
  return { ...ui, ListGroupItem: vi.fn(ui.ListGroupItem) };
});

test('moving a plan keeps empty days and skips unchanged days', async () => {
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

  const plan = { day: '2026-07-01', time: null, note: '' };
  await sync.mutate('trip', (tx) => {
    tx.insert('plans', { ...plan, id: 'bus', title: 'Bus' });
    tx.insert('plans', {
      ...plan,
      id: 'walk',
      title: 'Walk',
      day: '2026-07-02',
    });
    tx.insert('plans', {
      ...plan,
      id: 'train',
      title: 'Train',
      day: '2026-07-03',
    });
  });
  await act(async () =>
    root.render(
      <ToastProvider>
        <PlanPage />
      </ToastProvider>,
    ),
  );

  const days = () =>
    Array.from(container.querySelectorAll('section'), (day) =>
      Array.from(day.querySelectorAll('h2, li, p'), (item) => item.textContent),
    );

  expect(days()).toEqual([
    ['Wednesday 1 July', 'Bus'],
    ['Thursday 2 July', 'Walk'],
    ['Friday 3 July', 'Train'],
  ]);

  vi.mocked(ListGroupItem).mockClear();

  await act(async () => {
    await sync.update('trip', 'plans', 'walk', {
      day: '2026-07-01',
      time: '10:00',
    });
  });

  expect(days()).toEqual([
    ['Wednesday 1 July', '10:00Walk', 'Bus'],
    ['Thursday 2 July', 'Nothing planned'],
    ['Friday 3 July', 'Train'],
  ]);
  expect(ListGroupItem).toHaveBeenCalledTimes(2);

  vi.mocked(ListGroupItem).mockClear();

  await act(async () => {
    await sync.update('trip', 'plans', 'train', { note: 'Coach 4' });
  });

  expect(ListGroupItem).toHaveBeenCalledTimes(1);

  const edit = container.querySelector<HTMLButtonElement>(
    '[aria-label="Edit Train"]',
  )!;
  await act(async () => edit.click());

  expect(
    document.querySelector<HTMLTextAreaElement>('[role="dialog"] textarea')
      ?.value,
  ).toBe('Coach 4');
});
