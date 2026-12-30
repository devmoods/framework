// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';

import { TripsPage } from '../frontend/pages/TripsPage.js';
import { session } from '../frontend/session.js';
import { sync } from '../frontend/sync.js';
import { deleteTrip, trips } from '../frontend/trips.js';

const ski = { id: 'ski', name: 'Skiing', role: 'owner' as const, members: [] };
const row = {
  id: ski.id,
  name: ski.name,
  destination: '',
  startsOn: null,
  endsOn: null,
};

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  session.set({ id: 'me', name: 'Ola', email: 'ola@example.com' });
  await sync.clear();
  await sync.insert(ski.id, 'trips', row);
  trips.set([ski, { ...ski, id: 'hike', name: 'Hiking' }]);
});

afterEach(() => vi.unstubAllGlobals());

afterAll(() => sync.close());

async function showTrips() {
  const container = document.createElement('div');
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
  });

  await act(async () =>
    root.render(
      <MemoryRouter>
        <TripsPage />
      </MemoryRouter>,
    ),
  );
  await act(async () => sync.load('hike'));

  return () =>
    [...container.querySelectorAll('h2')].map((heading) => heading.textContent);
}

test('renaming one trip leaves the others alone', async () => {
  const names = await showTrips();

  expect(names()).toEqual(['Skiing', 'Hiking']);

  const status = vi.spyOn(sync, 'status');
  await act(async () => {
    await sync.update(ski.id, 'trips', ski.id, { name: 'Finse' });
  });

  expect(names()).toEqual(['Finse', 'Hiking']);
  expect(status).not.toHaveBeenCalledWith('hike');
});

test('a trip can disappear and come back while offline', async () => {
  const names = await showTrips();
  await act(async () => deleteTrip(ski.id));

  expect(names()).toEqual(['Hiking']);

  await act(async () => {
    await sync.insert(ski.id, 'trips', row);
  });

  expect(names()).toEqual(['Skiing', 'Hiking']);
});

test('reading a deleted trip after a failed clear hides it again', async () => {
  const names = await showTrips();
  await act(async () => deleteTrip(ski.id));

  const error = new Error('No disk');
  vi.spyOn(IDBObjectStore.prototype, 'delete').mockImplementation(() => {
    throw error;
  });

  await expect(sync.clear(ski.id)).rejects.toBe(error);

  // Render the page again while the trip is missing from memory.
  await act(async () => {
    session.set({ ...session.get()!, name: 'Kari' });
  });
  await act(async () => sync.load(ski.id));

  expect(names()).toEqual(['Hiking']);
});

test('the next change retries a failed read of another trip', async () => {
  const read = vi
    .spyOn(IDBObjectStore.prototype, 'get')
    .mockImplementation(() => {
      throw new Error('No disk');
    });
  const names = await showTrips();

  expect(names()).toEqual(['Skiing', 'Hiking']);

  read.mockRestore();
  const retry = vi.spyOn(IDBObjectStore.prototype, 'get');
  await act(async () => {
    await sync.update(ski.id, 'trips', ski.id, { name: 'Finse' });
  });

  expect(retry).toHaveBeenCalledWith('hike');
});
