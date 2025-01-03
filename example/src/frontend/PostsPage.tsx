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
      <header className="dmk-padding-top-m">
        <h1 className="dmk-text-title1">Blog</h1>
      </header>

      <Stack className="dmk-margin-top-m">
        {posts?.map((post) => (
          <article key={post.id} className="dmk-padding-m">
            <h2 className="dmk-text-title2">{post.title}</h2>
            {post.content}

            <PostEditorModal post={post} onSubmit={counter.increase} />
            <DeleteButton post={post} onSuccess={counter.increase} />
          </article>
        ))}
      </Stack>

      <PostEditor post={null} onSubmit={counter.increase} />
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
  isSuccess?: boolean;
  message?: string;
}

function PostEditor({
  onSubmit,
  post,
}: {
  onSubmit: () => void;
  post: PostRecord | null;
}) {
  const [state, formAction, isPending] = useActionState(async function action(
    prevState: ActionState | null,
    formData: FormData,
  ): Promise<ActionState> {
    try {
      const id = formData.get('_id');
      if (id) {
        await fetch(`/posts/${id}`, {
          method: 'PUT',
          body: JSON.stringify(Object.fromEntries(formData.entries())),
        });
      } else {
        await fetch('/posts', {
          method: 'POST',
          body: JSON.stringify(Object.fromEntries(formData.entries())),
        });
      }
      onSubmit();
    } catch {
      return {
        isSuccess: false,
        message: 'Failed to submit',
      };
    }
    return {
      isSuccess: true,
      message: 'Post created',
    };
  }, null);

  return (
    <Stack as="form" action={formAction}>
      {state && (
        <Alert
          intent={state.isSuccess ? 'success' : 'error'}
          title={state.message}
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
        defaultValue={post?.title}
      />
      <Input
        multiline
        name="content"
        label="Content"
        defaultValue={post?.content}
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
