import {
  Alert,
  Avatar,
  Button,
  Input,
  ListGroup,
  ListGroupItem,
  Panel,
  Picker,
  RadioGroup,
  Radio,
  RelativeTime,
  Stack,
  Text,
  useConfirm,
  useMutation,
  useToast,
} from '@devmoods/ui';
import { memo, useState, type SubmitEvent } from 'react';
import {
  useFateClient,
  useLiveListView,
  useLiveView,
  useRequest,
  useView,
  useViews,
  view,
  type ViewRef,
} from 'react-fate';
import { Link, useNavigate, useParams } from 'react-router';

import { type Project, type TaskStatus } from '../../fate/views.js';
import { statusLabels, useTaskActions } from '../components/TaskItem.js';
import { errorMessage, unwrap } from '../errors.js';
import { Spinner } from '../PageState.js';
import { useSession } from '../session.js';
import { useIsLoaded } from '../useIsLoaded.js';
import {
  CommentsView,
  CommentView,
  MembershipView,
  MembersView,
  TaskDetailView,
} from '../views.js';

/** The project, for the title and the people a task can be given to. */
const TaskProjectView = view<Project>()({
  id: true,
  title: true,
  members: MembersView,
});

type Task = ReturnType<typeof useTask>;

function useTask(ref: ViewRef<'Task'>) {
  return useLiveView(TaskDetailView, ref);
}

const Comment = memo(function Comment({
  comment: ref,
  onDelete,
}: {
  comment: ViewRef<'Comment'>;
  onDelete: (id: string) => Promise<void>;
}) {
  const comment = useView(CommentView, ref);
  const { author } = comment;
  const { user } = useSession();
  return (
    <ListGroupItem
      start={<Avatar name={author?.name ?? '?'} size={32} aria-hidden />}
      title={
        <Stack horizontal inline spacing="s" alignItems="baseline">
          <strong>{author?.name ?? 'Gone'}</strong>
          <Text as="span" variant="footnote" muted>
            <RelativeTime date={comment.createdAt} format="short" />
          </Text>
        </Stack>
      }
      description={<span className="notes">{comment.body}</span>}
      end={
        author?.id === user.id ? (
          <Button
            size="s"
            variant="text"
            onClick={() => void onDelete(comment.id)}
          >
            Delete
          </Button>
        ) : null
      }
    />
  );
});

function Comments({ task }: { task: Task }) {
  const fate = useFateClient();
  const toast = useToast();
  const { user } = useSession();
  const [comments, loadMore] = useLiveListView(CommentsView, task.comments);
  const [body, setBody] = useState('');

  const add = useMutation((text: string) =>
    unwrap(
      fate.mutations.comment.add({
        input: { taskId: task.id, body: text },
        insert: { into: task.comments, position: 'after' },
        optimistic: {
          id: `optimistic:${crypto.randomUUID()}`,
          body: text,
          createdAt: new Date().toISOString(),
          author: { id: user.id, name: user.name },
        },
        view: CommentView,
      }),
    ),
  );

  const remove = async (id: string) => {
    try {
      await unwrap(
        fate.mutations.comment.delete({ input: { id }, delete: true }),
      );
    } catch (error) {
      toast({
        intent: 'error',
        title: 'Could not delete',
        description: errorMessage(error),
      });
    }
  };

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const text = body.trim();
    if (!text) {
      return;
    }
    setBody('');
    void add.mutate(text).catch(() => setBody(text));
  };

  return (
    <Panel title="Comments">
      <Stack spacing="m">
        {comments.length > 0 ? (
          <ListGroup flush>
            {comments.map(({ node }) => (
              <Comment key={node.id} comment={node} onDelete={remove} />
            ))}
          </ListGroup>
        ) : (
          <Text muted>No comments yet.</Text>
        )}
        {loadMore && (
          <Button variant="text" onClick={() => void loadMore()}>
            Show more
          </Button>
        )}
        <Stack as="form" spacing="s" onSubmit={submit}>
          <Input
            label="Comment"
            multiline
            autoGrow
            rows={2}
            maxLength={5000}
            value={body}
            onChange={(event) => setBody(event.currentTarget.value)}
            error={add.error != null ? errorMessage(add.error) : undefined}
          />
          <Button type="submit" variant="outlined">
            Send
          </Button>
        </Stack>
      </Stack>
    </Panel>
  );
}

function Notes({ task }: { task: Task }) {
  const fate = useFateClient();
  const [notes, setNotes] = useState(task.notes);
  const [editing, setEditing] = useState(false);
  const save = useMutation(() =>
    unwrap(
      fate.mutations.task.update({
        input: { id: task.id, notes },
        optimistic: { notes },
      }),
    ),
  );

  if (!editing) {
    return (
      <Stack spacing="s">
        {task.notes ? (
          <Text className="notes">{task.notes}</Text>
        ) : (
          <Text muted>No notes.</Text>
        )}
        <Button
          variant="text"
          size="s"
          onClick={() => {
            setNotes(task.notes);
            setEditing(true);
          }}
        >
          Edit notes
        </Button>
      </Stack>
    );
  }

  return (
    <Stack
      as="form"
      spacing="s"
      onSubmit={async (event: SubmitEvent<HTMLFormElement>) => {
        event.preventDefault();
        try {
          await save.mutate(undefined);
          setEditing(false);
        } catch {
          // Shown in the form
        }
      }}
    >
      {save.error != null && (
        <Alert intent="error" title={errorMessage(save.error)} />
      )}
      <Input
        label="Notes"
        multiline
        autoGrow
        rows={4}
        maxLength={5000}
        value={notes}
        onChange={(event) => setNotes(event.currentTarget.value)}
      />
      <Stack horizontal inline spacing="s">
        <Button type="submit" size="s" isPending={save.isPending}>
          Save
        </Button>
        <Button variant="text" size="s" onClick={() => setEditing(false)}>
          Cancel
        </Button>
      </Stack>
    </Stack>
  );
}

function TaskDetails({
  task: taskRef,
  project: projectRef,
}: {
  task: ViewRef<'Task'>;
  project: ViewRef<'Project'>;
}) {
  const task = useTask(taskRef);
  const project = useView(TaskProjectView, projectRef);
  const [members] = useLiveListView(MembersView, project.members);
  const people = useViews(
    MembershipView,
    members.map(({ node }) => node),
  );
  const { assignee } = task;
  const actions = useTaskActions();
  const fate = useFateClient();
  const confirm = useConfirm();
  const toast = useToast();
  const navigate = useNavigate();

  const deleteTask = async () => {
    const confirmed = await confirm({
      intent: 'danger',
      title: `Delete "${task.title}"?`,
      confirmLabel: 'Delete task',
    });
    if (!confirmed) {
      return;
    }
    try {
      await unwrap(
        fate.mutations.task.delete({ input: { id: task.id }, delete: true }),
      );
      await navigate(`/projects/${project.id}`);
    } catch (error) {
      toast({
        intent: 'error',
        title: 'Could not delete',
        description: errorMessage(error),
      });
    }
  };

  return (
    <Stack spacing="l" padding="l" style={{ maxWidth: 720 }}>
      <Stack spacing="xs">
        <Link to={`/projects/${project.id}`}>← {project.title}</Link>
        <Text as="h1" variant="title1">
          {task.title}
        </Text>
        <Text variant="footnote" muted>
          Changed <RelativeTime date={task.updatedAt} />
        </Text>
      </Stack>
      <RadioGroup
        aria-label="Status"
        name="status"
        variant="toggleGroup"
        value={task.status}
        onChange={(event) =>
          void actions.setStatus(
            task.id,
            event.currentTarget.value as TaskStatus,
          )
        }
      >
        {(['todo', 'doing', 'done'] as const).map((status) => (
          <Radio key={status} value={status}>
            {statusLabels[status]}
          </Radio>
        ))}
      </RadioGroup>
      <Picker
        label="Who does it"
        clearable
        value={assignee?.id ?? null}
        options={people.map((membership) => ({
          value: membership.user.id,
          label: membership.user.name,
        }))}
        onChange={(value) => {
          const person = people.find(
            (membership) => membership.user.id === value,
          );
          void actions.assign(
            task.id,
            person ? { id: person.user.id, name: person.user.name } : null,
          );
        }}
      />
      <Notes task={task} />
      <Comments task={task} />
      <Stack horizontal inline>
        <Button
          variant="text"
          intent="danger"
          onClick={() => void deleteTask()}
        >
          Delete task
        </Button>
      </Stack>
    </Stack>
  );
}

const taskRequest = (projectId: string, taskId: string) => ({
  task: { id: taskId, view: TaskDetailView },
  project: { id: projectId, view: TaskProjectView },
});

export function TaskPage() {
  const { projectId = '', taskId = '' } = useParams<'projectId' | 'taskId'>();
  const isLoaded = useIsLoaded(taskRequest(projectId, taskId));
  return isLoaded ? (
    <LoadedTask projectId={projectId} taskId={taskId} />
  ) : (
    <Spinner />
  );
}

function LoadedTask({
  projectId,
  taskId,
}: {
  projectId: string;
  taskId: string;
}) {
  const { task, project } = useRequest(taskRequest(projectId, taskId));
  return <TaskDetails task={task} project={project} />;
}
