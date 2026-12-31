import {
  Alert,
  Avatar,
  Badge,
  Button,
  DatePicker,
  DropdownMenu,
  EmptyState,
  Grid,
  Input,
  ListGroup,
  ListGroupItem,
  Modal,
  Panel,
  Stack,
  Text,
  useConfirm,
  useModal,
  useMutation,
  useToast,
} from '@devmoods/ui';
import {
  memo,
  useLayoutEffect,
  useRef,
  useState,
  type SubmitEvent,
} from 'react';
import {
  useFateClient,
  useLiveListView,
  useLiveView,
  useRequest,
  useView,
  useViews,
  type ViewRef,
} from 'react-fate';
import { useNavigate, useParams } from 'react-router';

import { type TaskStatus } from '../../fate/views.js';
import { fromDay, toDay } from '../../shared/days.js';
import { Day } from '../components/Day.js';
import { statusLabels, TaskItem } from '../components/TaskItem.js';
import { errorMessage, unwrap } from '../errors.js';
import { Spinner } from '../PageState.js';
import { useSession } from '../session.js';
import { useIsLoaded } from '../useIsLoaded.js';
import {
  MembershipView,
  MembersView,
  ProjectView,
  TaskCardView,
  TasksView,
  TaskStatusView,
} from '../views.js';

type Project = ReturnType<typeof useProject>;

function useProject(ref: ViewRef<'Project'>) {
  return useLiveView(ProjectView, ref);
}

function AddTask({ project }: { project: Project }) {
  const fate = useFateClient();
  const [title, setTitle] = useState('');
  const add = useMutation((taskTitle: string) =>
    unwrap(
      fate.mutations.task.create({
        input: { projectId: project.id, title: taskTitle },
        insert: { into: project.tasks, position: 'after' },
        optimistic: {
          id: `optimistic:${crypto.randomUUID()}`,
          title: taskTitle,
          status: 'todo',
          commentCount: 0,
          projectId: project.id,
          assignee: null,
          updatedAt: new Date().toISOString(),
        },
        view: TaskCardView,
      }),
    ),
  );

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const taskTitle = title.trim();
    if (!taskTitle) {
      return;
    }
    // Empty at once, so the next one can be typed while this one is saved
    setTitle('');
    void add.mutate(taskTitle).catch(() => setTitle(taskTitle));
  };

  return (
    <Stack
      as="form"
      horizontal
      spacing="s"
      alignItems="flex-end"
      onSubmit={submit}
    >
      <Input
        label="New task"
        required
        maxLength={200}
        value={title}
        onChange={(event) => setTitle(event.currentTarget.value)}
        error={add.error != null ? errorMessage(add.error) : undefined}
      />
      <Button type="submit">Add</Button>
    </Stack>
  );
}

function Board({ project }: { project: Project }) {
  const [items, loadMore] = useLiveListView(TasksView, project.tasks);
  // Only the status decides the column. TaskItem reads the full card.
  const refs = items.map(({ node }) => node);
  const tasks = useViews(TaskStatusView, refs);
  const columns = (['todo', 'doing', 'done'] as const).map((status) => ({
    status,
    tasks: refs.filter((_, index) => tasks[index]?.status === status),
  }));

  return (
    <Stack spacing="m">
      <AddTask project={project} />
      {items.length === 0 ? (
        <EmptyState
          size="s"
          title="No tasks yet"
          description="Add what needs to be done. Then people can take a task each."
        />
      ) : (
        <Grid minItemWidth={280} spacing="m">
          {columns.map((column) => (
            <Column
              key={column.status}
              status={column.status}
              tasks={column.tasks}
            />
          ))}
        </Grid>
      )}
      {loadMore && (
        <Button variant="outlined" onClick={() => void loadMore()}>
          Show more tasks
        </Button>
      )}
    </Stack>
  );
}

function Column({
  status,
  tasks,
}: {
  status: TaskStatus;
  tasks: ReadonlyArray<ViewRef<'Task'> & { id: string | number }>;
}) {
  return (
    <Stack as="section" spacing="s" padding="s" className="board-column">
      <Stack horizontal alignItems="center" justifyContent="space-between">
        <Text as="h2" variant="headline">
          {statusLabels[status]}
        </Text>
        <Badge pill uppercase={false}>
          {tasks.length}
        </Badge>
      </Stack>
      {tasks.length > 0 && (
        <ListGroup>
          {tasks.map((task) => (
            <TaskItem key={task.id} task={task} />
          ))}
        </ListGroup>
      )}
    </Stack>
  );
}

const Member = memo(function Member({
  membership: ref,
  isOwner,
  onRemove,
}: {
  membership: ViewRef<'Membership'>;
  isOwner: boolean;
  onRemove: (node: ViewRef<'Membership'>, name: string, isMe: boolean) => void;
}) {
  const membership = useView(MembershipView, ref);
  const { user } = useSession();
  const isMe = membership.user.id === user.id;
  const canRemove = membership.role !== 'owner' && (isOwner || isMe);
  return (
    <ListGroupItem
      start={<Avatar name={membership.user.name} size={32} aria-hidden />}
      title={isMe ? `${membership.user.name} (you)` : membership.user.name}
      description={membership.role === 'owner' ? 'Owner' : undefined}
      end={
        canRemove ? (
          <Button
            size="s"
            variant="text"
            intent="danger"
            onClick={() => onRemove(ref, membership.user.name, isMe)}
          >
            {isMe ? 'Leave' : 'Remove'}
          </Button>
        ) : null
      }
    />
  );
});

function Members({ project, isOwner }: { project: Project; isOwner: boolean }) {
  const fate = useFateClient();
  const toast = useToast();
  const confirm = useConfirm();
  const navigate = useNavigate();
  const [members] = useLiveListView(MembersView, project.members);
  const [email, setEmail] = useState('');

  const invite = useMutation((address: string) =>
    unwrap(
      fate.mutations.project.invite({
        input: { projectId: project.id, email: address },
        insert: { into: project.members, position: 'after' },
        view: MembershipView,
      }),
    ),
  );

  // The connection changes when a neighbour joins or leaves. Read it on
  // click so the other rows can keep the same remove function.
  const connection = useRef(project.members);
  useLayoutEffect(() => {
    connection.current = project.members;
  }, [project.members]);

  const remove = async (
    node: ViewRef<'Membership'>,
    name: string,
    isMe: boolean,
  ) => {
    const from = connection.current;
    const confirmed = await confirm({
      intent: 'danger',
      title: isMe ? 'Leave the dugnad?' : `Remove ${name}?`,
      description: 'Their tasks are up for grabs again.',
      confirmLabel: isMe ? 'Leave' : 'Remove',
    });
    if (!confirmed) {
      return;
    }
    try {
      await unwrap(
        fate.mutations.member.remove({
          input: { id: String(node.id) },
          remove: { from, node },
        }),
      );
      if (isMe) {
        await navigate('/');
      }
    } catch (error) {
      toast({
        intent: 'error',
        title: 'Could not remove',
        description: errorMessage(error),
      });
    }
  };

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    try {
      await invite.mutate(email);
      toast({ title: 'Added', description: `We sent an email to ${email}.` });
      setEmail('');
    } catch {
      // Shown on the field
    }
  };

  return (
    <Panel title="People">
      <Stack spacing="m">
        <ListGroup flush>
          {members.map(({ node }) => (
            <Member
              key={node.id}
              membership={node}
              isOwner={isOwner}
              onRemove={remove}
            />
          ))}
        </ListGroup>
        <Stack as="form" spacing="s" onSubmit={submit}>
          <Input
            type="email"
            label="Add a neighbour"
            hint="They get an email, and log in with it"
            required
            value={email}
            onChange={(event) => setEmail(event.currentTarget.value)}
            error={
              invite.error != null ? errorMessage(invite.error) : undefined
            }
          />
          <Button type="submit" variant="outlined" isPending={invite.isPending}>
            Add
          </Button>
        </Stack>
      </Stack>
    </Panel>
  );
}

function EditProject({
  project,
  onClose,
}: {
  project: Project;
  onClose: () => void;
}) {
  const fate = useFateClient();
  const [title, setTitle] = useState(project.title);
  const [description, setDescription] = useState(project.description);
  const [happensOn, setHappensOn] = useState<Date | null>(
    project.happensOn ? fromDay(project.happensOn) : null,
  );
  const save = useMutation(() => {
    const changes = {
      title,
      description,
      happensOn: happensOn ? toDay(happensOn) : null,
    };
    return unwrap(
      fate.mutations.project.update({
        input: { id: project.id, ...changes },
        optimistic: changes,
      }),
    );
  });

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    try {
      await save.mutate(undefined);
      onClose();
    } catch {
      // Shown in the form
    }
  };

  return (
    <Stack as="form" spacing="m" onSubmit={submit}>
      {save.error != null && (
        <Alert intent="error" title={errorMessage(save.error)} />
      )}
      <Input
        label="What is it?"
        required
        maxLength={200}
        value={title}
        onChange={(event) => setTitle(event.currentTarget.value)}
      />
      <DatePicker label="When" value={happensOn} onChange={setHappensOn} />
      <Input
        label="Good to know"
        multiline
        autoGrow
        rows={3}
        maxLength={2000}
        value={description}
        onChange={(event) => setDescription(event.currentTarget.value)}
      />
      <Modal.Footer>
        <Button variant="text" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" isPending={save.isPending}>
          Save
        </Button>
      </Modal.Footer>
    </Stack>
  );
}

function ProjectDetails({ project: ref }: { project: ViewRef<'Project'> }) {
  const project = useProject(ref);
  const fate = useFateClient();
  const { user } = useSession();
  const confirm = useConfirm();
  const toast = useToast();
  const navigate = useNavigate();
  const edit = useModal();
  const [members] = useLiveListView(MembersView, project.members);
  const memberships = useViews(
    MembershipView,
    members.map(({ node }) => node),
  );
  const isOwner = memberships.some(
    (membership) =>
      membership.user.id === user.id && membership.role === 'owner',
  );

  const deleteProject = async () => {
    const confirmed = await confirm({
      intent: 'danger',
      title: `Delete "${project.title}"?`,
      description: 'The tasks and comments are deleted too. For everybody.',
      confirmLabel: 'Delete dugnad',
    });
    if (!confirmed) {
      return;
    }
    try {
      await unwrap(
        fate.mutations.project.delete({
          input: { id: project.id },
          delete: true,
        }),
      );
      await navigate('/');
    } catch (error) {
      toast({
        intent: 'error',
        title: 'Could not delete',
        description: errorMessage(error),
      });
    }
  };

  return (
    <Stack spacing="l" padding="l">
      <Stack horizontal alignItems="flex-start" justifyContent="space-between">
        <Stack spacing="xs">
          <Text variant="footnote" muted>
            {project.happensOn ? (
              <Day day={project.happensOn} />
            ) : (
              'No date yet'
            )}
          </Text>
          <Text as="h1" variant="title1">
            {project.title}
          </Text>
          {project.description && (
            <Text className="notes">{project.description}</Text>
          )}
        </Stack>
        <DropdownMenu
          label="More"
          buttonProps={{ variant: 'outlined', size: 's' }}
          items={[
            { label: 'Edit', action: edit.open },
            ...(isOwner
              ? [
                  {
                    label: 'Delete',
                    intent: 'danger' as const,
                    action: () => void deleteProject(),
                  },
                ]
              : []),
          ]}
        />
      </Stack>
      <Stack
        horizontal={[false, false, true]}
        spacing="l"
        alignItems="flex-start"
      >
        <Stack spacing="m" style={{ flex: 3 }}>
          <Board project={project} />
        </Stack>
        <Stack style={{ flex: 1, minWidth: 260 }}>
          <Members project={project} isOwner={isOwner} />
        </Stack>
      </Stack>
      <Modal
        title="Edit"
        sheet={[true, false, false]}
        isOpen={edit.isOpen}
        onDismiss={edit.dismiss}
      >
        <EditProject project={project} onClose={edit.dismiss} />
      </Modal>
    </Stack>
  );
}

const projectRequest = (id: string) => ({
  project: { id, view: ProjectView },
});

export function ProjectPage() {
  const { projectId = '' } = useParams<'projectId'>();
  const isLoaded = useIsLoaded(projectRequest(projectId));
  return isLoaded ? <LoadedProject id={projectId} /> : <Spinner />;
}

function LoadedProject({ id }: { id: string }) {
  const { project } = useRequest(projectRequest(id));
  return <ProjectDetails project={project} />;
}
