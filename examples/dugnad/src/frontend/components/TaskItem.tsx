import {
  Badge,
  Button,
  DropdownMenu,
  LinkOverlay,
  ListGroupItem,
  Stack,
  Text,
  useToast,
} from '@devmoods/ui';
import { memo } from 'react';
import { useFateClient, useLiveView, type ViewRef } from 'react-fate';
import { Link } from 'react-router';

import { type TaskStatus } from '../../fate/views.js';
import { errorMessage, unwrap } from '../errors.js';
import { useSession } from '../session.js';
import { TaskCardView } from '../views.js';

export const statusLabels: Record<TaskStatus, string> = {
  todo: 'To do',
  doing: 'Doing',
  done: 'Done',
};

/**
 * Changes of a task. They show at once, and fate rolls them back if the
 * server says no.
 */
export function useTaskActions() {
  const fate = useFateClient();
  const toast = useToast();
  const { user } = useSession();

  const run = async (change: Promise<unknown>) => {
    try {
      await change;
    } catch (error) {
      toast({
        intent: 'error',
        title: 'Could not change the task',
        description: errorMessage(error),
      });
    }
  };

  return {
    setStatus: (id: string, status: TaskStatus) =>
      run(
        unwrap(
          fate.mutations.task.update({
            input: { id, status },
            optimistic: { status },
            view: TaskCardView,
          }),
        ),
      ),
    assign: (id: string, assignee: { id: string; name: string } | null) =>
      run(
        unwrap(
          fate.mutations.task.update({
            input: { id, assigneeId: assignee?.id ?? null },
            optimistic: { assignee },
            view: TaskCardView,
          }),
        ),
      ),
    take: (id: string) =>
      run(
        unwrap(
          fate.mutations.task.update({
            input: { id, assigneeId: user.id, status: 'doing' },
            optimistic: {
              assignee: { id: user.id, name: user.name },
              status: 'doing',
            },
            view: TaskCardView,
          }),
        ),
      ),
  };
}

export const TaskItem = memo(function TaskItem({
  task: ref,
  showStatus = false,
}: {
  task: ViewRef<'Task'>;
  /** For "My tasks": the status instead of the name, which is your own. */
  showStatus?: boolean;
}) {
  // Live: each card has its own subscription. fate has no way to subscribe
  // to all the tasks of a project at once.
  const task = useLiveView(TaskCardView, ref);
  const { user } = useSession();
  const actions = useTaskActions();
  const link = `/projects/${task.projectId}/tasks/${task.id}`;

  return (
    <ListGroupItem
      title={
        <LinkOverlay as={Link} to={link}>
          {task.title}
        </LinkOverlay>
      }
      description={
        <Stack horizontal inline spacing="s" alignItems="center" wrap>
          <Text as="span" muted>
            {showStatus
              ? statusLabels[task.status]
              : (task.assignee?.name ?? 'Nobody yet')}
          </Text>
          {task.commentCount > 0 && (
            <Badge pill uppercase={false}>
              {task.commentCount === 1
                ? '1 comment'
                : `${task.commentCount} comments`}
            </Badge>
          )}
        </Stack>
      }
      end={
        <Stack horizontal inline spacing="xs" alignItems="center">
          {!task.assignee && task.status !== 'done' && (
            <Button
              size="s"
              variant="outlined"
              onClick={() => actions.take(task.id)}
            >
              Take it
            </Button>
          )}
          <DropdownMenu
            label="Status"
            buttonProps={{
              size: 's',
              variant: 'text',
              'aria-label': `Change "${task.title}"`,
            }}
            items={[
              ...(['todo', 'doing', 'done'] as const).map((status) => ({
                label: statusLabels[status],
                selected: task.status === status,
                action: () => actions.setStatus(task.id, status),
              })),
              { label: null, separator: true },
              task.assignee?.id === user.id
                ? {
                    label: 'Let it go',
                    action: () => actions.assign(task.id, null),
                  }
                : {
                    label: 'Take it',
                    action: () =>
                      actions.assign(task.id, { id: user.id, name: user.name }),
                  },
            ]}
          />
        </Stack>
      }
    />
  );
});
