// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';

import { useTripContext } from '../frontend/hooks.js';
import { TripLayout } from '../frontend/pages/TripLayout.js';
import { sync } from '../frontend/sync.js';
import { deleteTrip, trips } from '../frontend/trips.js';

const trip = { id: 'ski', name: 'Skiing', role: 'owner' as const, members: [] };
const page = { cursor: 1, epoch: 0, hasMore: false, changes: [] };

const Tab = vi.fn(function Tab() {
  return useTripContext().row.name;
});

beforeEach(async () => {
  await sync.clear();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', undefined);
});

afterEach(() => vi.unstubAllGlobals());

afterAll(() => sync.close());

async function showTrip() {
  const container = document.createElement('div');
  const root = createRoot(container);

  onTestFinished(async () => {
    await act(async () => root.unmount());
  });

  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/trips/ski']}>
        <Routes>
          <Route path="/trips/:tripId" element={<TripLayout />}>
            <Route index element={<Tab />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    ),
  );
  return container;
}

test('opening a trip offline reads only that trip and follows local changes', async () => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  trips.set([{ ...trip, id: 'hike' }, trip]);
  const read = vi.spyOn(IDBObjectStore.prototype, 'get');

  const container = await showTrip();
  await act(async () => sync.load(trip.id));

  expect(container.textContent).toContain('Getting the trip');
  expect(read.mock.calls).toEqual([[trip.id]]);

  await act(async () => {
    await sync.insert(trip.id, 'trips', {
      id: trip.id,
      name: 'Skiing at Finse',
      destination: 'Finse',
      startsOn: null,
      endsOn: null,
    });
  });

  expect(container.querySelector('h1')?.textContent).toBe('Skiing at Finse');

  await act(async () => trips.clear());

  expect(container.textContent).toContain('There is no trip here');

  await act(async () => trips.set([trip]));

  expect(container.querySelector('h1')?.textContent).toBe('Skiing at Finse');

  await act(async () => deleteTrip(trip.id));

  expect(container.textContent).toContain('There is no trip here');
});

test('the wait ends even when the first pull has no trip row', async () => {
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  trips.set([trip]);
  vi.stubGlobal('fetch', async () => Response.json(page));

  const container = await showTrip();
  await act(async () => sync.load(trip.id));

  expect(container.textContent).toContain('Getting the trip');

  online.mockReturnValue(true);
  await act(async () => sync.sync(trip.id));

  expect(container.textContent).toContain('There is no trip here');
});

test('a failed sync and a retry with no changes update only the badge', async () => {
  trips.set([trip]);
  const data = {
    id: trip.id,
    name: trip.name,
    destination: '',
    startsOn: null,
    endsOn: null,
  };
  const pull = vi
    .fn(async () => Response.json(page))
    .mockResolvedValueOnce(
      Response.json({
        ...page,
        changes: [{ entity: 'trips', id: trip.id, op: 'upsert', data }],
      }),
    );
  vi.stubGlobal('fetch', pull);

  const container = await showTrip();
  await act(async () => sync.sync(trip.id));
  const badge = () => container.querySelector('.sync-badge')?.textContent;

  expect(container.querySelector('.trip-main')?.textContent).toBe('Skiing');
  expect(badge()).toBe('Saved');

  Tab.mockClear();
  pull.mockResolvedValueOnce(new Response(null, { status: 503 }));
  await act(async () => sync.sync(trip.id));

  expect(badge()).toBe('No contact');

  await act(async () => sync.sync(trip.id));

  expect(badge()).toBe('Saved');
  expect(Tab).not.toHaveBeenCalled();
});
