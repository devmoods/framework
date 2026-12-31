import {
  Alert,
  Badge,
  Button,
  Card,
  DatePicker,
  EmptyState,
  Grid,
  Input,
  LinkOverlay,
  Modal,
  Stack,
  Text,
  useModal,
  useMutation,
  useToast,
} from '@devmoods/ui';
import { useState, type SubmitEvent } from 'react';
import { useFateClient, useRequest, useView, type ViewRef } from 'react-fate';
import { Link, useNavigate } from 'react-router';

import { toDay } from '../../shared/days.js';
import { Day } from '../components/Day.js';
import { errorMessage, unwrap } from '../errors.js';
import { Spinner } from '../PageState.js';
import { useIsLoaded } from '../useIsLoaded.js';
import { ProjectCardView, ProjectsView } from '../views.js';

function ProjectCard({ project: ref }: { project: ViewRef<'Project'> }) {
  const project = useView(ProjectCardView, ref);
  return (
    <Card
      eyebrow={project.happensOn ? <Day day={project.happensOn} /> : 'No date'}
      // Right under the h1 of the page
      titleAs="h2"
      title={
        <LinkOverlay as={Link} to={`/projects/${project.id}`}>
          {project.title}
        </LinkOverlay>
      }
      description={
        <Text muted className="dmk-line-clamp-2">
          {project.description}
        </Text>
      }
      actions={
        <Badge pill uppercase={false}>
          {project.taskCount === 1 ? '1 task' : `${project.taskCount} tasks`}
        </Badge>
      }
    />
  );
}

/** The list on the page. A new project is put first in it. */
type ProjectList = ReadonlyArray<ViewRef<'Project'>>;

function NewProject({
  projects,
  onClose,
}: {
  projects: ProjectList;
  onClose: () => void;
}) {
  const fate = useFateClient();
  const toast = useToast();
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [happensOn, setHappensOn] = useState<Date | null>(null);

  const create = useMutation(() =>
    unwrap(
      fate.mutations.project.create({
        input: {
          title,
          description,
          happensOn: happensOn ? toDay(happensOn) : null,
        },
        view: ProjectCardView,
        insert: { into: projects, position: 'before' },
      }),
    ),
  );

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    try {
      const project = await create.mutate(undefined);
      onClose();
      toast({ title: 'Made it', description: 'Now add the tasks.' });
      if (project) {
        await navigate(`/projects/${project.id}`);
      }
    } catch {
      // Shown in the form
    }
  };

  return (
    <Stack as="form" spacing="m" onSubmit={submit}>
      {create.error != null && (
        <Alert intent="error" title={errorMessage(create.error)} />
      )}
      <Input
        label="What is it?"
        required
        maxLength={200}
        autoFocus
        value={title}
        onChange={(event) => setTitle(event.currentTarget.value)}
      />
      <DatePicker label="When" value={happensOn} onChange={setHappensOn} />
      <Input
        label="Good to know"
        hint="Where to meet, what to bring"
        multiline
        autoGrow
        rows={3}
        maxLength={2000}
        value={description}
        onChange={(event) => setDescription(event.currentTarget.value)}
      />
      <Modal.Footer>
        <Button variant="text" intent="neutral" onClick={onClose}>
          Cancel
        </Button>
        <Button type="submit" isPending={create.isPending}>
          Make it
        </Button>
      </Modal.Footer>
    </Stack>
  );
}

const projectsRequest = { projects: ProjectsView };

export function ProjectsPage() {
  return useIsLoaded(projectsRequest) ? <LoadedProjects /> : <Spinner />;
}

function LoadedProjects() {
  const { projects } = useRequest(projectsRequest);
  const modal = useModal();

  return (
    <Stack spacing="l" padding="l">
      <Stack horizontal alignItems="center" justifyContent="space-between">
        <Text as="h1" variant="title1">
          Projects
        </Text>
        <Button onClick={modal.open}>New dugnad</Button>
      </Stack>
      {projects.length === 0 ? (
        <EmptyState
          title="No dugnad yet"
          description="Make one, or ask a neighbour to add you to theirs."
          actions={<Button onClick={modal.open}>New dugnad</Button>}
        />
      ) : (
        <Grid as="ul" minItemWidth={260}>
          {projects.map((project) => (
            <li key={project.id} style={{ display: 'flex' }}>
              <ProjectCard project={project} />
            </li>
          ))}
        </Grid>
      )}
      <Modal
        title="New dugnad"
        sheet={[true, false, false]}
        isOpen={modal.isOpen}
        onDismiss={modal.dismiss}
      >
        <NewProject projects={projects} onClose={modal.dismiss} />
      </Modal>
    </Stack>
  );
}
