// @vitest-environment happy-dom
import 'fake-indexeddb/auto';
import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { type Trip } from '../api/trips.js';
import { type User } from '../api/users.js';
import { expired, session } from '../frontend/session.js';
import { sync } from '../frontend/sync.js';
import { trips } from '../frontend/trips.js';

const ola: User = { id: 'ola', name: 'Ola', email: 'ola@example.com' };
const kari: User = { id: 'kari', name: 'Kari', email: 'kari@example.com' };

const ski: Trip = { id: 'ski', name: 'Skiing', role: 'owner', members: [] };
const hike: Trip = { id: 'hike', name: 'Hiking', role: 'owner', members: [] };

const row = (trip: Trip) => ({
  id: trip.id,
  name: trip.name,
  destination: '',
  startsOn: null,
  endsOn: null,
});

/** The trips on the server. */
let server: Trip[];
let calls: string[];
/** Waits for it before it answers a path. */
let hold: Record<string, Promise<unknown>>;
/** Answers a path with this, and not with what is on the server. */
let respond: Record<string, () => Response>;

beforeEach(async () => {
  localStorage.clear();
  await sync.clear();
  server = [ski];
  calls = [];
  hold = {};
  respond = {};
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('EventSource', undefined);
  vi.stubGlobal(
    'fetch',
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname.replace('/api/v1', '');
      calls.push(`${request.method} ${path}`);

      // Made now, like a server that is quick but far away
      const list = [...server];
      await hold[path];

      const custom = respond[path]?.();
      if (custom) {
        return custom;
      }
      if (path === '/csrf') {
        return Response.json({ token: 'csrf' });
      }
      if (path === '/auth/passwordless/login') {
        return Response.json({ token: 'access' }, { status: 201 });
      }
      if (path === '/auth/me') {
        return Response.json(ola);
      }
      if (path === '/trips') {
        return Response.json(list);
      }

      const id = path.replace('/sync/', '');
      if (request.method === 'POST') {
        server = [...server, { ...hike, id }];
        return Response.json({ revision: 1, rejected: [] });
      }

      const trip = server.find((each) => each.id === id)!;
      return Response.json({
        cursor: 1,
        epoch: 0,
        hasMore: false,
        changes: [{ entity: 'trips', id, op: 'upsert', data: row(trip) }],
      });
    },
  );
});

afterEach(() => vi.unstubAllGlobals());

afterAll(() => sync.close());

/** Opens the login link of Ola. */
async function openLoginLink() {
  window.history.replaceState(null, '', '/login/link');
  // The router reads the URL when it is made
  vi.resetModules();
  const { App } = await import('../frontend/App.js');
  const app = await import('../frontend/sync.js');

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    container.remove();
    await app.sync.close();
  });
  await act(async () => root.render(<App />));

  return {
    logIn: () => act(async () => container.querySelector('button')!.click()),
    /** React shows the changes when this resolves, so `check` can not look at the page. */
    waitFor: (check: () => void) => act(() => vi.waitFor(check)),
    text: () => container.textContent,
    names: () =>
      [...container.querySelectorAll('h2')].map(
        (heading) => heading.textContent,
      ),
  };
}

const count = (call: string) => calls.filter((each) => each === call).length;
const tripIds = () => trips.get().map(({ id }) => id);

test('a new device asks for the trips without waiting for the user', async () => {
  const user = Promise.withResolvers<void>();
  hold['/auth/me'] = user.promise;
  const page = await openLoginLink();

  await page.logIn();

  expect(calls).toEqual([
    'GET /csrf',
    'POST /auth/passwordless/login',
    'GET /trips',
    'GET /auth/me',
  ]);

  user.resolve();
  await page.waitFor(() => expect(calls).toContain('GET /sync/ski'));

  expect(page.names()).toEqual(['Skiing']);
  // Once each: the login knows who it is, and has the list
  expect(count('GET /auth/me')).toBe(1);
  expect(count('GET /trips')).toBe(1);
});

test('the login works when the list fails, and the next focus gets it', async () => {
  respond['/trips'] = () => new Response(null, { status: 503 });
  const page = await openLoginLink();

  await page.logIn();
  await page.waitFor(() => expect(session.get()).toEqual(ola));

  expect(page.text()).toContain('New trip');
  expect(tripIds()).toEqual([]);

  delete respond['/trips'];
  await act(async () => window.dispatchEvent(new Event('focus')));
  await page.waitFor(() => expect(tripIds()).toEqual(['ski']));

  expect(page.names()).toEqual(['Skiing']);
});

test('a login that fails gives no trips', async () => {
  // Nobody waits for the list then, so its error must not be unhandled
  respond['/trips'] = () => new Response(null, { status: 503 });
  respond['/auth/me'] = () => new Response(null, { status: 503 });
  const page = await openLoginLink();

  await page.logIn();

  expect(page.text()).toContain('Something went wrong');
  expect(session.get()).toBeNull();
  expect(tripIds()).toEqual([]);
});

test('what was made before the login expired is sent, and then the list is read', async () => {
  session.set(ola);
  expired.set(true);
  trips.set([hike]);
  await sync.insert(hike.id, 'trips', row(hike));
  respond['/sync/hike'] = () => new Response(null, { status: 401 });
  const page = await openLoginLink();
  await page.waitFor(() => expect(tripIds()).toEqual(['ski', 'hike']));

  delete respond['/sync/hike'];
  calls = [];
  await page.logIn();
  await page.waitFor(() => expect(tripIds()).toEqual(['ski', 'hike']));
  await page.waitFor(() => expect(calls).toContain('GET /trips'));

  expect(calls.indexOf('GET /trips')).toBeGreaterThan(
    calls.indexOf('POST /sync/hike'),
  );
  expect(server.map(({ id }) => id)).toEqual(['ski', 'hike']);
});

test('the trips of the one who used the device before are gone', async () => {
  // Kari can not use the cookie of Ola, so nothing of Kari is sent
  session.set(kari);
  trips.set([hike]);
  await sync.insert(hike.id, 'trips', row(hike));
  respond['/auth/me'] = () => new Response(null, { status: 401 });
  respond['/sync/hike'] = () => new Response(null, { status: 401 });
  const page = await openLoginLink();

  delete respond['/auth/me'];
  await page.logIn();
  await page.waitFor(() => expect(tripIds()).toEqual(['ski']));

  expect(session.get()).toEqual(ola);
  expect(page.names()).toEqual(['Skiing']);
});

test('a trip that is made in another tab while the login runs is kept', async () => {
  const user = Promise.withResolvers<void>();
  hold['/auth/me'] = user.promise;
  const page = await openLoginLink();
  await page.logIn();

  expect(calls).toContain('GET /trips');

  // After the server made the list
  await sync.insert(hike.id, 'trips', row(hike));
  trips.set([hike]);
  user.resolve();
  await page.waitFor(() => expect(tripIds()).toEqual(['ski', 'hike']));

  expect(page.names()).toEqual(['Skiing', 'Hiking']);
});
