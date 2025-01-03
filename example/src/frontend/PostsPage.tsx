import {
  Alert,
  Button,
  Input,
  Modal,
  Stack,
  useCounter,
  useModal,
  useQuery,
} from '@devmoods/ui';
import { useActionState, useTransition } from 'react';

import { fetch } from './fetch.js';

interface PostRecord {
  id: string;
  title: string;
  content: string;
}

export function PostsPage() {
  const counter = useCounter();
  const { data: posts, error } = useQuery(
    (signal) => {
      return fetch<PostRecord[]>('/posts', {
        signal,
      }).then((response) => response.jsonData!);
    },
    [counter.value],
  );

  if (error) {
    throw error;
  }

  return (
    <div>
      <header className="dmk-padding-top-xl">
        <h1 className="dmk-text-title1 dmk-text-600">Blog</h1>
      </header>

      <Stack className="dmk-margin-top-m" spacing="l">
        {posts?.length === 0 && <div>No posts</div>}
        {posts?.map((post) => (
          <article key={post.id}>
            <h2 className="dmk-text-title2 dmk-margin-bottom-s">
              {post.title}
            </h2>
            <div>{post.content}</div>

            <Stack horizontal spacing="xs" className="dmk-margin-top-m">
              <PostEditorModal post={post} onSubmit={counter.increase} />
              <DeleteButton post={post} onSuccess={counter.increase} />
            </Stack>
          </article>
        ))}
      </Stack>

      <div className="dmk-padding-top-xl">
        <PostEditor post={null} onSubmit={counter.increase} />
      </div>
    </div>
  );
}

function DeleteButton({
  post,
  onSuccess,
}: {
  post: PostRecord;
  onSuccess: () => void;
}) {
  const [isPending, startTransition] = useTransition();
  return (
    <Button
      variant="outlined"
      intent="danger"
      size="s"
      disabled={isPending}
      onClick={() => {
        startTransition(async () => {
          await fetch(`/posts/${post.id}`, {
            method: 'DELETE',
          });
          onSuccess();
        });
      }}
    >
      Delete
    </Button>
  );
}

interface ActionState {
  state: 'initial' | 'success' | 'error';
  defaultValues?: PostRecord | null;
}

function PostEditor({
  onSubmit,
  post,
}: {
  onSubmit: () => void;
  post: PostRecord | null;
}) {
  const [state, formAction, isPending] = useActionState(
    async function action(
      prevState: ActionState,
      formData: FormData | null,
    ): Promise<ActionState> {
      if (formData == null) {
        return {
          state: 'initial',
          defaultValues: null,
        };
      }
      const formValues = Object.fromEntries(
        formData.entries(),
      ) as unknown as PostRecord;
      try {
        const id = formData.get('_id');
        if (id) {
          await fetch(`/posts/${id}`, {
            method: 'PUT',
            body: JSON.stringify(formValues),
          });
        } else {
          await fetch('/posts', {
            method: 'POST',
            body: JSON.stringify(formValues),
          });
        }
        onSubmit();
      } catch {
        return {
          state: 'error',
          defaultValues: formValues,
        };
      }
      return {
        state: 'success',
        defaultValues: null,
      };
    },
    {
      state: 'initial',
      defaultValues: post as any,
    },
  );

  return (
    <Stack as="form" action={formAction}>
      {state.state !== 'initial' && (
        <Alert
          intent={
            state.state === 'success'
              ? 'success'
              : state.state === 'error'
                ? 'error'
                : 'none'
          }
          title={state.state === 'error' ? 'Failed to submit' : 'Post created'}
          onClose={() => formAction(null)}
        />
      )}
      <Input
        type="hidden"
        name="_id"
        value={post?.id}
        style={{ display: 'none' }}
      />
      <Input
        type="text"
        name="title"
        label="Title"
        defaultValue={state.defaultValues?.title}
      />
      <Input
        multiline
        name="content"
        label="Content"
        defaultValue={state.defaultValues?.content}
      />
      <Button type="submit" disabled={isPending}>
        {post ? 'Update' : 'Create'}
      </Button>
    </Stack>
  );
}

export function PostEditorModal({
  post,
  onSubmit,
}: {
  post: PostRecord | null;
  onSubmit: () => void;
}) {
  const modal = useModal();

  return (
    <>
      <Button onClick={modal.open} size="s">
        Edit
      </Button>
      {modal.isOpen && (
        <Modal title="Post Editor" onDismiss={modal.dismiss}>
          <PostEditor
            post={post}
            onSubmit={() => {
              onSubmit();
              modal.dismiss();
            }}
          />
        </Modal>
      )}
    </>
  );
}
