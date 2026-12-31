import {
  Button,
  EmptyState,
  Input,
  ListGroup,
  Panel,
  Stack,
  Text,
  useMutation,
  useToast,
} from '@devmoods/ui';
import { Suspense, useState, type ReactNode, type SubmitEvent } from 'react';
import { useFateClient, useListView, useRequest, useView } from 'react-fate';
import { Link } from 'react-router';

import { Passkeys, usePasskeys } from '../components/Passkeys.js';
import { TaskItem } from '../components/TaskItem.js';
import { errorMessage, unwrap } from '../errors.js';
import { Spinner } from '../PageState.js';
import { useSession } from '../session.js';
import { useIsLoaded } from '../useIsLoaded.js';
import { OpenTasksView, ViewerView } from '../views.js';

function Name({ name }: { name: string }) {
  const fate = useFateClient();
  const toast = useToast();
  const { refresh } = useSession();
  const [value, setValue] = useState(name);
  const rename = useMutation(() =>
    unwrap(
      fate.mutations.user.rename({
        input: { name: value },
        optimistic: { name: value.trim() },
      }),
    ),
  );

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    try {
      await rename.mutate(undefined);
      // The name in the header comes from /auth/me, not from fate
      refresh();
      toast({ title: 'Saved', description: 'The others see the new name.' });
    } catch {
      // Shown on the field
    }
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
        label="Your name"
        hint="What the neighbours see"
        required
        maxLength={60}
        value={value}
        onChange={(event) => setValue(event.currentTarget.value)}
        error={rename.error != null ? errorMessage(rename.error) : undefined}
      />
      <Button type="submit" variant="outlined" isPending={rename.isPending}>
        Save
      </Button>
    </Stack>
  );
}

const viewerRequest = { viewer: { view: ViewerView } };

// Always from the server: tasks given to you elsewhere are not in the cache
const viewerOptions = { mode: 'stale-while-revalidate' } as const;

export function MyTasksPage() {
  // Start the REST request even while fate loads the viewer.
  const passkeys = usePasskeys();
  const isLoaded = useIsLoaded(viewerRequest, viewerOptions);

  if (!isLoaded) {
    return <Spinner />;
  }

  return (
    <Suspense fallback={<Spinner />}>
      <Viewer>
        <Passkeys passkeys={passkeys} />
      </Viewer>
    </Suspense>
  );
}

function Viewer({ children }: { children: ReactNode }) {
  const { viewer: ref } = useRequest(viewerRequest, viewerOptions);
  const viewer = useView(ViewerView, ref);
  const [tasks, loadMore] = useListView(OpenTasksView, viewer?.openTasks);

  if (!viewer) {
    return null;
  }

  return (
    <Stack spacing="l" padding="l" style={{ maxWidth: 720 }}>
      <Text as="h1" variant="title1">
        My tasks
      </Text>
      {tasks && tasks.length > 0 ? (
        <ListGroup>
          {tasks.map(({ node }) => (
            <TaskItem key={node.id} task={node} showStatus />
          ))}
        </ListGroup>
      ) : (
        <EmptyState
          title="Nothing to do"
          description="Take a task in one of your projects."
          actions={
            <Button as={Link} to="/">
              See the projects
            </Button>
          }
        />
      )}
      {loadMore && (
        <Button variant="outlined" onClick={() => void loadMore()}>
          Show more
        </Button>
      )}
      <Panel title="You">
        <Stack spacing="m">
          <Text muted>{viewer.email}</Text>
          <Name name={viewer.name} />
        </Stack>
      </Panel>
      {children}
    </Stack>
  );
}
