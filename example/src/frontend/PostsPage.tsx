import {
  Alert,
  Button,
  Input,
  Modal,
  Panel,
  Stack,
  useCounter,
  useModal,
  useMutation,
  useQuery,
} from '@devmoods/ui';
import { useTransition } from 'react';
import { Helmet } from 'react-helmet-async';
import { Link } from 'react-router';

import { SignedIn, useCurrentUser, VerifyEmailBanner } from './Auth.js';
import { fetch } from './fetch.js';
import { Logo } from './Logo.js';
import { useEventSource } from './useEventSource.js';
import { jsonStringifyFormData, useForm } from './useForm.js';

interface PostRecord {
  id: string;
  title: string;
  content: string;
}

function Header() {
  const currentUser = useCurrentUser();

  return (
    <Stack
      as="header"
      horizontal
      className="dmk-padding-top-xl"
      alignItems="center"
      justifyContent="space-between"
    >
      <Logo />
      {currentUser ? (
        <div>
          Logged in as <strong>{currentUser.email}</strong>.{' '}
          <a href="/api/auth/logout">Sign out</a>
        </div>
      ) : (
        <Link to="/auth">Sign in</Link>
      )}
    </Stack>
  );
}

export function PostsPage() {
  const counter = useCounter();
  const {
    data: posts,
    error,
    refetch,
  } = useQuery(
    (signal) => {
      return fetch<PostRecord[]>('/posts', {
        signal,
      }).then((response) => response.jsonData!);
    },
    [counter.value],
  );

  useEventSource('/api/updates', {
    onMessage(message) {
      if (message.type === 'postsUpdated') {
        refetch();
      }
    },
  });

  if (error) {
    throw error;
  }

  return (
    <div>
      <Helmet title="Posts" />
      <Header />
      <SignedIn>
        <SubscriptionBanner />
      </SignedIn>
      <Stack className="dmk-margin-top-m" spacing="l">
        <VerifyEmailBanner />
        {posts?.length === 0 && <div>No posts</div>}
        {posts?.map((post) => (
          <Panel key={post.id}>
            <h2 className="dmk-text-title2 dmk-margin-bottom-s">
              {post.title}
            </h2>
            <div>{post.content}</div>

            <Stack horizontal spacing="xs" className="dmk-margin-top-m">
              <PostEditorModal post={post} onSubmit={counter.increase} />
              <DeleteButton post={post} onSuccess={counter.increase} />
            </Stack>
          </Panel>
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

function PostEditor({
  onSubmit,
  post,
}: {
  onSubmit: () => void;
  post: PostRecord | null;
}) {
  const form = useForm(async (formData) => {
    const id = formData.get('_id');
    if (id) {
      await fetch(`/posts/${id}`, {
        method: 'PUT',
        body: jsonStringifyFormData(formData),
      });
    } else {
      await fetch('/posts', {
        method: 'POST',
        body: jsonStringifyFormData(formData),
      });
    }
    onSubmit();
  }, post);

  return (
    <Stack as="form" action={form.action}>
      {form.state !== 'initial' && (
        <Alert
          intent={
            form.state === 'success'
              ? 'success'
              : form.state === 'error'
                ? 'error'
                : 'none'
          }
          title={form.state === 'error' ? 'Failed to submit' : 'Post created'}
          onClose={form.resetState}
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
        defaultValue={form.defaultValues?.title}
      />
      <Input
        multiline
        name="content"
        label="Content"
        defaultValue={form.defaultValues?.content}
      />
      <Button type="submit" disabled={form.isPending}>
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

function SubscriptionBanner() {
  const currentUser = useCurrentUser();

  if (currentUser) {
    return null;
  }

  return <SubscribeButton />;
}

function SubscribeButton() {
  const mutation = useMutation(async () => {
    const response = await fetch<{ url: string }>('/subscriptions', {
      method: 'POST',
      body: JSON.stringify({
        plan: 'pro',
      }),
    });

    const { url } = response.jsonData!;

    window.location.href = url;
  });

  return <Button onClick={mutation.mutate}>Subscribe</Button>;
}

export function Subscribed() {
  useQuery(async (signal) => {
    const response = await fetch('/subscriptions/success', {
      signal,
    });

    if (response.ok) {
      return response.jsonData;
    }
  }, []);

  return <div>Subscribed</div>;
}
