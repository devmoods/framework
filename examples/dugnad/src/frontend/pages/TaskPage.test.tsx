// @vitest-environment happy-dom
import { ConfirmProvider, ToastProvider } from '@devmoods/ui';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import * as fate from 'react-fate';
import { MemoryRouter, Route, Routes } from 'react-router';

import { TaskPage } from './TaskPage.js';

import { CommentView } from '../views.js';

const author = { id: 'me', name: 'Alex' };
const createdAt = '2026-06-01T12:00:00Z';

vi.mock('../session.js', () => ({
  useSession: () => ({ user: author }),
}));

function discussion() {
  const first = { id: 'first', body: 'When do we start?', createdAt, author };
  const second = { id: 'reply', body: 'At noon.', createdAt, author: null };
  const pagination = { hasNext: false, hasPrevious: false };
  const project = {
    id: 'p',
    title: 'Spring',
    members: { items: [], pagination },
  };
  const task = {
    id: 't',
    title: 'Rake',
    status: 'todo',
    notes: '',
    assignee: null,
    createdAt,
    updatedAt: createdAt,
    comments: { items: [{ node: first, cursor: first.id }], pagination },
  };
  let reply!: () => void;
  const client = fate.createClient({
    roots: {
      project: fate.clientRoot('Project'),
      task: fate.clientRoot('Task'),
    },
    types: [
      { type: 'Project', fields: { members: { listOf: 'Membership' } } },
      { type: 'Membership', fields: { user: { type: 'User' } } },
      {
        type: 'Task',
        fields: { assignee: { type: 'User' }, comments: { listOf: 'Comment' } },
      },
      { type: 'Comment', fields: { author: { type: 'User' } } },
      { type: 'User' },
    ],
    transport: {
      fetchById: async (type) => [type === 'Task' ? task : project],
      subscribeById: () => () => {},
      subscribeConnection(
        procedure,
        _type,
        _args,
        _select,
        _selectionArgs,
        { onEvent },
      ) {
        if (procedure === 'Task.comments') {
          reply = () =>
            onEvent({
              type: 'appendNode',
              nodeType: 'Comment',
              edge: { node: second },
            });
        }
        return () => {};
      },
    },
  });

  return { client, reply: () => reply() };
}

test('a reply skips the first comment, which still shows a change of name', async () => {
  const { client, reply } = discussion();
  const useView = vi.spyOn(fate, 'useView');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
    useView.mockRestore();
  });

  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/projects/p/tasks/t']}>
        <fate.FateClient client={client}>
          <ToastProvider>
            <ConfirmProvider>
              <Routes>
                <Route
                  path="/projects/:projectId/tasks/:taskId"
                  element={<TaskPage />}
                />
              </Routes>
            </ConfirmProvider>
          </ToastProvider>
        </fate.FateClient>
      </MemoryRouter>,
    ),
  );

  const first = expect.objectContaining({ id: 'first' });

  expect(useView).toHaveBeenCalledWith(CommentView, first);
  expect(container.textContent).toContain('Alex');

  useView.mockClear();
  await act(async () => reply());

  expect(
    Array.from(container.querySelectorAll('.notes'), (el) => el.textContent),
  ).toEqual(['When do we start?', 'At noon.']);
  expect(useView).not.toHaveBeenCalledWith(CommentView, first);

  await act(async () => {
    client.write('User', { ...author, name: 'Sam' }, new Set(['id', 'name']));
  });

  expect(container.textContent).toContain('Sam');
});
