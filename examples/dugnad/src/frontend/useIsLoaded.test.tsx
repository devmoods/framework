// @vitest-environment happy-dom
import {
  ConfirmProvider,
  ErrorBoundary,
  type ErrorBoundaryFallbackProps,
  ToastProvider,
} from '@devmoods/ui';
import { act, Suspense, type ReactElement } from 'react';
import { createRoot } from 'react-dom/client';
import * as fate from 'react-fate';
import { MemoryRouter, Route, Routes } from 'react-router';

import { MyTasksPage } from './pages/MyTasksPage.js';
import { ProjectPage } from './pages/ProjectPage.js';
import { ProjectsPage } from './pages/ProjectsPage.js';
import { TaskPage } from './pages/TaskPage.js';

vi.mock('./session.js', () => ({
  useSession: () => ({ user: { id: 'me', name: 'Ola' } }),
}));

vi.mock('./api.js', () => ({ api: async () => [] }));

const pagination = { hasNext: false, hasPrevious: false };
const me = { id: 'me', name: 'Ola', email: 'ola@example.com' };
const project = {
  id: 'p',
  title: 'Spring',
  description: '',
  happensOn: null,
  taskCount: 1,
  tasks: { items: [], pagination },
  members: { items: [], pagination },
};
const task = {
  id: 't',
  title: 'Rake',
  status: 'todo',
  notes: '',
  commentCount: 0,
  projectId: 'p',
  assignee: null,
  createdAt: '2026-06-01T12:00:00Z',
  updatedAt: '2026-06-01T12:00:00Z',
  comments: { items: [], pagination },
};
const viewer = { ...me, openTasks: { items: [], pagination } };

/** A client where each read waits for `answer()`, or fails with `fail()`. */
function createSlowClient() {
  let gate = Promise.withResolvers<void>();
  const read = vi.fn<(what: string) => Promise<void>>(() => gate.promise);

  const client = fate.createClient({
    roots: {
      viewer: fate.clientRoot('User'),
      project: fate.clientRoot('Project'),
      projects: fate.clientRoot('Project'),
      task: fate.clientRoot('Task'),
    },
    types: [
      { type: 'User', fields: { openTasks: { listOf: 'Task' } } },
      { type: 'Membership', fields: { user: { type: 'User' } } },
      { type: 'Comment', fields: { author: { type: 'User' } } },
      {
        type: 'Task',
        fields: {
          assignee: { type: 'User' },
          comments: { listOf: 'Comment' },
        },
      },
      {
        type: 'Project',
        fields: {
          tasks: { listOf: 'Task' },
          members: { listOf: 'Membership' },
        },
      },
    ],
    transport: {
      async fetchById(type) {
        await read(type);
        return [type === 'Task' ? task : project];
      },
      async fetchList() {
        await read('projects');
        return { items: [{ node: project, cursor: 'p' }], pagination };
      },
      async fetchQuery() {
        await read('viewer');
        return viewer;
      },
      subscribeById: () => () => {},
      subscribeConnection: () => () => {},
    },
  });

  return {
    client,
    read,
    answer: () => act(async () => gate.resolve()),
    async fail(error: Error) {
      await act(async () => gate.reject(error));
      gate = Promise.withResolvers<void>();
    },
  };
}

/** Like `BoundaryFallback` in `LoggedIn.tsx`. */
function Failed({ error, resetErrorBoundary }: ErrorBoundaryFallbackProps) {
  const client = fate.useFateClient();

  const retry = () => {
    client.clearFailedReads();
    resetErrorBoundary();
  };

  return <button onClick={retry}>{(error as Error).message}</button>;
}

async function show(
  client: ReturnType<typeof createSlowClient>['client'],
  path: string,
) {
  // React renders this each time a page suspends.
  const Suspended = vi.fn(() => <p>Suspended</p>);
  const page = (element: ReactElement) => (
    <Suspense fallback={<Suspended />}>{element}</Suspense>
  );

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const close = () => act(async () => root.unmount());
  onTestFinished(async () => {
    await close();
    vi.unstubAllGlobals();
  });

  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={[path]}>
        <fate.FateClient client={client}>
          <ToastProvider>
            <ConfirmProvider>
              <ErrorBoundary FallbackComponent={Failed}>
                <Routes>
                  <Route path="/" element={page(<ProjectsPage />)} />
                  <Route path="/me" element={page(<MyTasksPage />)} />
                  <Route
                    path="/projects/:projectId"
                    element={page(<ProjectPage />)}
                  />
                  <Route
                    path="/projects/:projectId/tasks/:taskId"
                    element={page(<TaskPage />)}
                  />
                </Routes>
              </ErrorBoundary>
            </ConfirmProvider>
          </ToastProvider>
        </fate.FateClient>
      </MemoryRouter>,
    ),
  );

  return { container, Suspended, close };
}

test.each([
  { path: '/', reads: ['projects'], text: 'New dugnad' },
  { path: '/me', reads: ['viewer'], text: 'Nothing to do' },
  { path: '/projects/p', reads: ['Project'], text: 'New task' },
  {
    path: '/projects/p/tasks/t',
    reads: ['Project', 'Task'],
    text: 'Delete task',
  },
])(
  '$path waits for its data without suspending, and reads it once',
  async ({ path, reads, text }) => {
    const useRequest = vi.spyOn(fate, 'useRequest');
    const { client, read, answer } = createSlowClient();
    const { container, Suspended } = await show(client, path);

    expect(container.textContent).not.toContain(text);
    expect(useRequest).not.toHaveBeenCalled();

    await answer();

    expect(container.textContent).toContain(text);
    expect(Suspended).not.toHaveBeenCalled();
    expect(read.mock.calls.flat().sort()).toEqual(reads);
  },
);

test.each([
  { path: '/', reads: [] },
  // Always asks again, and shows what it has in the meantime
  { path: '/me', reads: ['viewer'] },
])('$path shows cached data at once', async ({ path, reads }) => {
  const { client, read, answer } = createSlowClient();
  const first = await show(client, path);
  await answer();
  const text = first.container.textContent;
  await first.close();

  const again = Promise.withResolvers<void>();
  read.mockClear();
  read.mockReturnValue(again.promise);
  const { container, Suspended } = await show(client, path);

  expect(container.textContent).toBe(text);
  expect(Suspended).not.toHaveBeenCalled();
  expect(read.mock.calls.flat()).toEqual(reads);

  await act(async () => again.resolve());

  expect(container.textContent).toBe(text);
});

test.each(['/projects/p', '/me'])(
  '%s gives a failed read to the error boundary, and can try again',
  async (path) => {
    // React logs what the boundary catches.
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { client, read, answer, fail } = createSlowClient();
    const { container } = await show(client, path);

    await fail(new TypeError('offline'));

    expect(container.textContent).toBe('offline');
    expect(read).toHaveBeenCalledTimes(1);

    await act(async () => container.querySelector('button')!.click());

    expect(container.textContent).not.toContain('offline');
    expect(read).toHaveBeenCalledTimes(2);

    await answer();

    expect(container.querySelector('h1')).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(2);
  },
);
