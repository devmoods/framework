// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';

import { TripLayout } from '../frontend/pages/TripLayout.js';
import { sync } from '../frontend/sync.js';
import { deleteTrip, trips } from '../frontend/trips.js';

test('opening a trip offline reads only that trip and follows local changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  const container = document.createElement('div');
  const root = createRoot(container);

  onTestFinished(async () => {
    await act(async () => root.unmount());
    await sync.close();
    vi.unstubAllGlobals();
  });

  const trip = {
    id: 'ski',
    name: 'Skiing',
    role: 'owner' as const,
    members: [],
  };
  trips.set([{ ...trip, id: 'hike' }, trip]);
  const read = vi.spyOn(IDBObjectStore.prototype, 'get');

  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/trips/ski']}>
        <Routes>
          <Route path="/trips/:tripId" element={<TripLayout />} />
        </Routes>
      </MemoryRouter>,
    ),
  );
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
