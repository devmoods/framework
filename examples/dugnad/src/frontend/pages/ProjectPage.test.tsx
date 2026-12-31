// @vitest-environment happy-dom
import { ConfirmProvider, ToastProvider } from '@devmoods/ui';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import * as fate from 'react-fate';
import { MemoryRouter, Route, Routes } from 'react-router';

import { ProjectPage } from './ProjectPage.js';

import { MembershipView, TaskCardView, TasksView } from '../views.js';

vi.mock('../session.js', () => ({
  useSession: () => ({ user: { id: 'me', name: 'Ola' } }),
}));

async function renderBoard() {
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

  const owner = { id: 'owner', role: 'owner', user: { id: 'me', name: 'Ola' } };
  const neighbour = {
    id: 'member',
    role: 'member',
    user: { id: 'k', name: 'Kari' },
  };
  let join!: () => void;
  let leave!: () => void;

  const roots = { project: fate.clientRoot('Project') };
  const mutations = { 'member.remove': fate.mutation('Membership') };
  const mutate = vi.fn().mockResolvedValue({ id: neighbour.id });
  const client = fate.createClient<[typeof roots, typeof mutations]>({
    roots,
    mutations,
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
      mutate,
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
          members: { items: [{ node: owner, cursor: owner.id }], pagination },
        },
      ],
      subscribeById: (_, id, _select, _args, { onData }) => {
        updates.set(String(id), onData);
        return () => updates.delete(String(id));
      },
      subscribeConnection(
        procedure,
        _type,
        _args,
        _select,
        _selectionArgs,
        { onEvent },
      ) {
        if (procedure === 'Project.members') {
          join = () =>
            onEvent({
              type: 'appendNode',
              nodeType: 'Membership',
              edge: { node: neighbour },
            });
          leave = () =>
            onEvent({
              type: 'deleteEdge',
              nodeType: 'Membership',
              id: neighbour.id,
            });
        }
        return () => {};
      },
    },
  });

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

  return { container, client, tasks, updates, join, leave, mutate };
}

test('moving a task skips the other card, which still gets live updates', async () => {
  const useLiveView = vi.spyOn(fate, 'useLiveView');
  const { container, tasks, updates } = await renderBoard();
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

test('a new comment updates the card without rendering the board', async () => {
  const useLiveListView = vi.spyOn(fate, 'useLiveListView');
  const { container, tasks, updates } = await renderBoard();
  const columns = container.querySelectorAll('.board-column');
  const paint = { ...tasks[1], commentCount: 1 };

  expect(useLiveListView).toHaveBeenCalledWith(TasksView, expect.anything());

  useLiveListView.mockClear();
  await act(async () => updates.get('Paint')!(paint));

  expect(columns[0]?.textContent).toContain('1 comment');
  expect(useLiveListView).not.toHaveBeenCalledWith(
    TasksView,
    expect.anything(),
  );

  await act(async () => updates.get('Paint')!({ ...paint, status: 'done' }));

  expect(columns[2]?.textContent).toContain('1 comment');
});

test('joining and leaving skip the owner row, which still shows a new name', async () => {
  const useView = vi.spyOn(fate, 'useView');
  const { container, client, join, leave } = await renderBoard();
  const owner = expect.objectContaining({ id: 'owner' });

  expect(useView).toHaveBeenCalledWith(MembershipView, owner);
  expect(container.textContent).toContain('Ola (you)');

  useView.mockClear();
  await act(async () => join());

  expect(container.textContent).toContain('Kari');
  expect(container.textContent).toContain('Remove');
  expect(useView).not.toHaveBeenCalledWith(MembershipView, owner);

  await act(async () => {
    client.write('User', { id: 'me', name: 'Alex' }, new Set(['id', 'name']));
  });

  expect(container.textContent).toContain('Alex (you)');

  useView.mockClear();
  await act(async () => leave());

  expect(container.textContent).not.toContain('Kari');
  expect(container.textContent).toContain('Alex (you)');
  expect(useView).not.toHaveBeenCalledWith(MembershipView, owner);
});

test('removing a new neighbour uses the current list and can be retried', async () => {
  const { container, client, join, mutate } = await renderBoard();
  const remove = vi.spyOn(client.mutations.member, 'remove');
  mutate.mockRejectedValueOnce(new TypeError('offline'));

  await act(async () => join());

  function clickRemove(parent: ParentNode) {
    const button = Array.from(parent.querySelectorAll('button')).find(
      (item) => item.textContent.trim() === 'Remove',
    );
    button!.click();
  }

  async function confirmRemoval() {
    await act(async () => clickRemove(container));
    // The confirmation dialog opens in a portal.
    await act(async () => clickRemove(document));
  }

  await confirmRemoval();

  expect(remove.mock.calls[0]?.[0]).toMatchObject({
    input: { id: 'member' },
    remove: {
      from: { items: [{ node: { id: 'owner' } }, { node: { id: 'member' } }] },
      node: { id: 'member' },
    },
  });
  expect(mutate.mock.calls[0]?.slice(0, 2)).toEqual([
    'member.remove',
    { id: 'member' },
  ]);
  expect(container.textContent).toContain('Could not remove');
  expect(container.textContent).toContain('Kari');

  await confirmRemoval();

  expect(mutate).toHaveBeenCalledTimes(2);
  expect(container.textContent).not.toContain('Kari');
});
