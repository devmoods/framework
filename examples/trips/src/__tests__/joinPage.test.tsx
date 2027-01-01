// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';

import { csrfFetch } from '../frontend/api.js';
import { JoinPage } from '../frontend/pages/JoinPage.js';
import { session } from '../frontend/session.js';
import { sync } from '../frontend/sync.js';
import { trips } from '../frontend/trips.js';

const ski = { id: 'ski', name: 'Skiing', role: 'member' as const, members: [] };
const hike = {
  id: 'hike',
  name: 'Hiking',
  role: 'owner' as const,
  members: [],
};

const csrf = 'GET /api/v1/csrf';
const paths = {
  invite: 'GET /api/v1/invites/link',
  accept: 'POST /api/v1/invites/link/accept',
  list: 'GET /api/v1/trips',
  ski: 'GET /api/v1/sync/ski',
  hike: 'GET /api/v1/sync/hike',
};

const pull = (id: string, name: string) => ({
  cursor: 1,
  epoch: 0,
  hasMore: false,
  changes: [
    {
      entity: 'trips',
      id,
      op: 'upsert',
      data: { id, name, destination: '', startsOn: null, endsOn: null },
    },
  ],
});

beforeEach(async () => {
  await sync.clear();
  vi.stubGlobal('EventSource', undefined);
  session.set({ id: 'me', name: 'Ola', email: 'ola@example.com' });
  trips.set([hike]);
});

afterEach(() => {
  trips.clear();
  session.clear();
  vi.unstubAllGlobals();
});

afterAll(() => sync.close());

/** Answers each request, but the ones in `held` first when they are released. */
function serve(held: string[] = []) {
  const calls: string[] = [];
  const release = new Map<string, () => void>();
  const failing = new Set<string>();
  const answers: Record<string, unknown> = {
    [csrf]: { token: 'csrf' },
    [paths.invite]: { tripName: 'Skiing', invitedBy: 'Kari' },
    [paths.accept]: { tripId: 'ski' },
    [paths.list]: [hike, ski],
    [paths.ski]: pull('ski', 'Skiing at Finse'),
    [paths.hike]: pull('hike', 'Hiking in Rondane'),
  };

  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const call = `${request.method} ${new URL(request.url).pathname}`;
      // Only the first change in the file gets the token
      if (call !== csrf) {
        calls.push(call);
      }

      if (held.includes(call)) {
        await new Promise<void>((resolve) => release.set(call, resolve));
      }
      return failing.has(call)
        ? new Response(null, { status: 503 })
        : Response.json(answers[call]);
    },
  );

  return {
    calls,
    failing,
    release: (call: string) => release.get(call)!(),
  };
}

async function openInvite() {
  const container = document.createElement('div');
  const root = createRoot(container);
  onTestFinished(() => root.unmount());

  root.render(
    <MemoryRouter initialEntries={['/join/link']}>
      <Routes>
        <Route path="/join/:token" element={<JoinPage />} />
        <Route path="/trips/ski" element={<h1>The trip is open</h1>} />
      </Routes>
    </MemoryRouter>,
  );
  await vi.waitFor(() =>
    expect(container.querySelector('button')).toBeTruthy(),
  );

  return {
    text: () => container.textContent,
    join: () => container.querySelector('button')!.click(),
  };
}

test('the page asks for the CSRF token before the user joins', async () => {
  const server = serve();
  const preload = vi.spyOn(csrfFetch, 'preloadToken');

  await openInvite();

  expect(preload).toHaveBeenCalledOnce();
  expect(server.calls).toEqual([paths.invite]);
});

test('joining opens the trip with its rows, and syncs each trip once', async () => {
  const server = serve();
  const page = await openInvite();

  page.join();
  await vi.waitFor(() => expect(page.text()).toBe('The trip is open'));

  expect(trips.get()).toEqual([hike, ski]);
  expect(sync.get('ski', 'trips', 'ski')?.name).toBe('Skiing at Finse');

  await vi.waitFor(() =>
    expect(sync.get('hike', 'trips', 'hike')?.name).toBe('Hiking in Rondane'),
  );

  expect(server.calls.toSorted()).toEqual(Object.values(paths).toSorted());
});

test('joining gets the list and the trip at the same time, and does not wait for the others', async () => {
  const server = serve([paths.list, paths.ski, paths.hike]);
  const page = await openInvite();

  page.join();
  await vi.waitFor(() =>
    expect(server.calls.slice(-2).toSorted()).toEqual([paths.ski, paths.list]),
  );
  server.release(paths.ski);
  await vi.waitFor(() => expect(sync.status('ski').pulled).toBe(true));

  // It is not in the list yet, so the page would say that there is no trip
  expect(page.text()).toContain('Join the trip');

  server.release(paths.list);
  await vi.waitFor(() => expect(page.text()).toBe('The trip is open'));

  await vi.waitFor(() => expect(server.calls.at(-1)).toBe(paths.hike));

  expect(sync.status('hike').pulled).toBe(false);

  server.release(paths.hike);
  await vi.waitFor(() => expect(sync.status('hike').pulled).toBe(true));
});

test('when the list fails, the user sees it and can join again', async () => {
  const server = serve();
  server.failing.add(paths.list);
  const page = await openInvite();

  page.join();
  await vi.waitFor(() => expect(page.text()).toContain('Something went wrong'));

  server.failing.clear();
  page.join();
  await vi.waitFor(() => expect(page.text()).toBe('The trip is open'));

  expect(trips.get()).toEqual([hike, ski]);
});

test('when only the rows fail, the trip opens and gets them later', async () => {
  const server = serve();
  server.failing.add(paths.ski);
  const page = await openInvite();

  page.join();
  await vi.waitFor(() => expect(page.text()).toBe('The trip is open'));

  expect(trips.get()).toEqual([hike, ski]);
  expect(sync.status('ski').pulled).toBe(false);

  server.failing.clear();
  await sync.sync('ski');

  expect(sync.get('ski', 'trips', 'ski')?.name).toBe('Skiing at Finse');
});

test('going offline right after joining shows an error, and not a missing trip', async () => {
  const server = serve([paths.accept]);
  const page = await openInvite();

  page.join();
  await vi.waitFor(() => expect(server.calls.at(-1)).toBe(paths.accept));

  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('offline');
  });
  server.release(paths.accept);

  await vi.waitFor(() => expect(page.text()).toContain('Are you online?'));

  expect(page.text()).toContain('Join the trip');
});
