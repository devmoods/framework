// @vitest-environment happy-dom
import { ConfirmProvider, ToastProvider } from '@devmoods/ui';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import * as fate from 'react-fate';
import { MemoryRouter, Route, Routes } from 'react-router';

import { ProjectPage } from './ProjectPage.js';

import { TaskCardView } from '../views.js';

vi.mock('../session.js', () => ({
  useSession: () => ({ user: { id: 'me', name: 'Ola' } }),
}));

function createBoard() {
  const tasks = ['Rake', 'Paint'].map((title) => ({
    id: title,
    title,
    status: 'todo',
    commentCount: 0,
    assignee: null,
    projectId: 'p',
    updatedAt: '2026-06-01T12:00:00Z',
  }));
  const pagination = { hasNext: false, hasPrevious: false };
  const updates = new Map<string, (record: unknown) => void>();
  const client = fate.createClient({
    roots: { project: fate.clientRoot('Project') },
    types: [
      {
        type: 'Project',
        fields: {
          tasks: { listOf: 'Task' },
          members: { listOf: 'Membership' },
        },
      },
      { type: 'Task', fields: { assignee: { type: 'User' } } },
      { type: 'User' },
      { type: 'Membership', fields: { user: { type: 'User' } } },
    ],
    transport: {
      fetchById: async () => [
        {
          id: 'p',
          title: 'Spring',
          description: '',
          happensOn: null,
          tasks: {
            items: tasks.map((node) => ({ node, cursor: node.id })),
            pagination,
          },
          members: { items: [], pagination },
        },
      ],
      subscribeById: (_, id, _select, _args, { onData }) => {
        updates.set(String(id), onData);
        return () => updates.delete(String(id));
      },
      subscribeConnection: () => () => {},
    },
  });

  return { client, tasks, updates };
}

test('moving a task skips the other card, which still gets live updates', async () => {
  const { client, tasks, updates } = createBoard();
  const useLiveView = vi.spyOn(fate, 'useLiveView');
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/projects/p']}>
        <fate.FateClient client={client}>
          <ToastProvider>
            <ConfirmProvider>
              <Routes>
                <Route path="/projects/:projectId" element={<ProjectPage />} />
              </Routes>
            </ConfirmProvider>
          </ToastProvider>
        </fate.FateClient>
      </MemoryRouter>,
    ),
  );

  const columns = container.querySelectorAll('.board-column');
  const paint = expect.objectContaining({ id: 'Paint' });

  expect(columns[0]?.textContent).toContain('Rake');
  expect(columns[0]?.textContent).toContain('Paint');
  expect(useLiveView).toHaveBeenCalledWith(TaskCardView, paint);

  useLiveView.mockClear();
  await act(async () => updates.get('Rake')!({ ...tasks[0], status: 'doing' }));

  expect(columns[0]?.textContent).not.toContain('Rake');
  expect(columns[0]?.textContent).toContain('Paint');
  expect(columns[1]?.textContent).toContain('Rake');
  expect(useLiveView).not.toHaveBeenCalledWith(TaskCardView, paint);

  await act(async () =>
    updates.get('Paint')!({ ...tasks[1], commentCount: 1 }),
  );

  expect(columns[0]?.textContent).toContain('1 comment');
});
