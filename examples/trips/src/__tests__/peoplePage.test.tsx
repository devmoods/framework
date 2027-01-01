// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router';

import { csrfFetch } from '../frontend/api.js';
import { PeoplePage } from '../frontend/pages/PeoplePage.js';
import { TripLayout } from '../frontend/pages/TripLayout.js';
import { session } from '../frontend/session.js';
import { sync } from '../frontend/sync.js';
import { trips } from '../frontend/trips.js';

const user = { id: 'me', name: 'Ola', email: 'ola@example.com' };
const ski = {
  id: 'ski',
  name: 'Skiing',
  role: 'owner' as const,
  members: [{ id: 'me', name: 'Ola', role: 'owner' as const }],
};
const row = {
  id: 'ski',
  name: 'Skiing',
  destination: '',
  startsOn: null,
  endsOn: null,
};

const invites = 'POST /api/v1/trips/ski/invites';
const pull = 'GET /api/v1/sync/ski';
const push = 'POST /api/v1/sync/ski';
const link = 'http://localhost/join/link';

beforeEach(async () => {
  await sync.clear();
  vi.stubGlobal('EventSource', undefined);
  session.set(user);
  trips.set([ski]);
});

afterEach(() => {
  trips.clear();
  session.clear();
  vi.unstubAllGlobals();
});

afterAll(() => sync.close());

/** A server that answers 404 for the trip until it `hasTrip`. */
function serve({ hasTrip }: { hasTrip: boolean }) {
  const server = {
    hasTrip,
    calls: [] as string[],
    inviteStatus: 201,
    /** Requests wait for this before they are answered. */
    held: new Map<string, Promise<void>>(),
  };

  function answer(call: string) {
    if (call === 'GET /api/v1/csrf') {
      return Response.json({ token: 'csrf' });
    }
    if (call === push) {
      server.hasTrip = true;
      return Response.json({ revision: 1, rejected: [] });
    }
    if (call === 'GET /api/v1/trips') {
      return Response.json(server.hasTrip ? [ski] : []);
    }
    if (!server.hasTrip) {
      return Response.json({ detail: 'No such trip' }, { status: 404 });
    }
    return call === invites
      ? Response.json({ url: link }, { status: server.inviteStatus })
      : Response.json({
          cursor: 1,
          epoch: 0,
          hasMore: false,
          changes: [{ entity: 'trips', id: 'ski', op: 'upsert', data: row }],
        });
  }

  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const call = `${request.method} ${new URL(request.url).pathname}`;
      server.calls.push(call);
      await server.held.get(call);
      return answer(call);
    },
  );
  return server;
}

function hold(server: ReturnType<typeof serve>, call: string) {
  const { promise, resolve } = Promise.withResolvers<void>();
  server.held.set(call, promise);
  return resolve;
}

async function openPeople() {
  const container = document.createElement('div');
  const root = createRoot(container);
  onTestFinished(() => root.unmount());

  root.render(
    <MemoryRouter initialEntries={['/trips/ski/people']}>
      <Routes>
        <Route path="/trips/:tripId" element={<TripLayout />}>
          <Route path="people" element={<PeoplePage />} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );

  const findButton = () =>
    [...container.querySelectorAll('button')].find(
      (button) => button.textContent === 'Make a link',
    );
  await vi.waitFor(() => expect(findButton()).toBeTruthy());

  return {
    text: () => container.textContent,
    link: () => container.querySelector<HTMLInputElement>('input')?.value,
    makeLink: () => findButton()!.click(),
  };
}

const isSynced = () => expect(sync.status('ski').status).toBe('synced');

test('the page asks for the CSRF token before the user makes a link', async () => {
  serve({ hasTrip: true });
  const preload = vi.spyOn(csrfFetch, 'preloadToken');

  await openPeople();

  await vi.waitFor(() => expect(preload).toHaveBeenCalledOnce());
});

test('a link does not wait for the sync when the server has the trip', async () => {
  const server = serve({ hasTrip: true });
  const page = await openPeople();
  await vi.waitFor(isSynced);

  const release = hold(server, pull);
  page.makeLink();
  await vi.waitFor(() => expect(page.link()).toBe(link));

  expect(sync.status('ski').status).toBe('syncing');
  expect(server.calls.filter((call) => call === invites)).toHaveLength(1);

  release();
  await vi.waitFor(isSynced);
});

test('a trip the server does not have is sent before its link is made', async () => {
  const server = serve({ hasTrip: false });
  const release = hold(server, push);
  await sync.insert('ski', 'trips', row);
  const page = await openPeople();
  await vi.waitFor(() => expect(server.calls).toContain(push));

  page.makeLink();
  await vi.waitFor(() => expect(server.calls).toContain(invites));

  expect(page.link()).toBeUndefined();

  release();
  await vi.waitFor(() => expect(page.link()).toBe(link));
});

test('a trip the user lost gives an error, and the sync finds out too', async () => {
  const server = serve({ hasTrip: true });
  const page = await openPeople();
  await vi.waitFor(isSynced);

  server.hasTrip = false;
  page.makeLink();
  await vi.waitFor(() => expect(page.text()).toContain('No such trip'));

  expect(sync.status('ski').status).toBe('error');
});

test('other errors are shown at once, and the user can try again', async () => {
  const server = serve({ hasTrip: true });
  const page = await openPeople();
  await vi.waitFor(isSynced);

  server.inviteStatus = 503;
  page.makeLink();
  await vi.waitFor(() => expect(page.text()).toContain('Something went wrong'));

  expect(server.calls.filter((call) => call === invites)).toHaveLength(1);

  server.inviteStatus = 201;
  page.makeLink();
  await vi.waitFor(() => expect(page.link()).toBe(link));
});
