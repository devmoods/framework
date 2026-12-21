// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';

import { type TestEntities } from './browser.js';

import { type SpaceStatus, type SyncClient } from '../client.js';
import { useRows, useSyncStatus } from '../react.js';

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function createFakeClient() {
  const listeners = new Set<() => void>();
  const state = {
    rows: [{ id: '1', name: 'Home' }],
    status: {
      status: 'synced',
      pending: 0,
      pulled: true,
      loaded: true,
    } as SpaceStatus,
  };
  const disconnect = vi.fn();
  const client = {
    connect: vi.fn(() => disconnect),
    subscribe: vi.fn((_spaceId: string, listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    rows: vi.fn(() => state.rows),
    status: vi.fn(() => state.status),
  };
  return {
    client: client as unknown as SyncClient<TestEntities>,
    connect: client.connect,
    disconnect,
    update(next: Partial<typeof state>) {
      Object.assign(state, next);
      listeners.forEach((listener) => listener());
    },
  };
}

function Projects({ client }: { client: SyncClient<TestEntities> }) {
  const projects = useRows(client, 'home', 'projects');
  const { status, pulled } = useSyncStatus(client, 'home');
  return (
    <p>
      {projects.map((project) => project.name).join(', ')} ({status}
      {pulled ? '' : ', loading'})
    </p>
  );
}

test('hooks read a space and keep it in sync while mounted', async () => {
  const fake = createFakeClient();
  const container = document.createElement('div');
  const root = createRoot(container);

  await act(async () => root.render(<Projects client={fake.client} />));

  expect(container.textContent).toBe('Home (synced)');
  expect(fake.connect).toHaveBeenCalledWith('home');

  await act(async () =>
    fake.update({
      rows: [
        { id: '1', name: 'Home' },
        { id: '2', name: 'Cabin' },
      ],
      status: { status: 'pending', pending: 1, pulled: true, loaded: true },
    }),
  );

  expect(container.textContent).toBe('Home, Cabin (pending)');

  await act(async () => root.unmount());

  expect(fake.disconnect).toHaveBeenCalledTimes(2);
});

test('on the server, a space is empty and loading', () => {
  const fake = createFakeClient();
  const html = renderToString(<Projects client={fake.client} />);

  expect(html.replaceAll('<!-- -->', '')).toBe('<p> (pending, loading)</p>');
  expect(fake.connect).not.toHaveBeenCalled();

  const noSpaceHtml = renderToString(<NoSpace client={fake.client} />);

  expect(noSpaceHtml.replaceAll('<!-- -->', '')).toBe('<p>0 synced false</p>');
});

function NoSpace({ client }: { client: SyncClient<TestEntities> }) {
  const projects = useRows(client, null, 'projects');
  const { status, pulled } = useSyncStatus(client, undefined);
  return (
    <p>
      {projects.length} {status} {String(pulled)}
    </p>
  );
}

test('without a space, hooks return nothing and stay disconnected', async () => {
  const fake = createFakeClient();
  const container = document.createElement('div');
  const root = createRoot(container);
  await act(async () => root.render(<NoSpace client={fake.client} />));

  expect(container.textContent).toBe('0 synced false');
  expect(fake.connect).not.toHaveBeenCalled();

  await act(async () => root.unmount());
});
