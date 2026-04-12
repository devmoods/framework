import {
  Alert,
  Button,
  Input,
  Modal,
  Panel,
  ResponsiveMobileAppHeader,
  ResponsiveMobileAppLayout,
  Stack,
  useCounter,
  useModal,
  useQuery,
} from '@devmoods/ui';
import { Helmet } from '@devmoods/ui/helmet';
import { useState, useTransition } from 'react';
import { Link, useLoaderData } from 'react-router';

import { SignedIn, useCurrentUser, VerifyEmailBanner } from './Auth.js';
import { Logo } from './components/Logo.js';
import { TestErrorBoundary } from './components/TestErrorBoundary.js';
import { fetch } from './fetch.js';
import { type SubscriptionPlan, type ReviewRecord } from './models.js';
import { SubscriptionBanner } from './SubscriptionPlans.js';
import { useEventSource } from './useEventSource.js';
import { jsonStringifyFormData, useForm } from './useForm.js';

function Header() {
  const currentUser = useCurrentUser();
  const [isSigningOut, setIsSigningOut] = useState(false);

  return (
    <ResponsiveMobileAppHeader title={<Logo />} height={64}>
      <Stack horizontal spacing="xs" justifyContent="flex-end">
        {currentUser ? (
          <div>
            Logged in as <strong>{currentUser.email}</strong>
            {currentUser.subscriptionPlan === 'premium' && '⭐️'}.{' '}
            <Button
              variant="text"
              size="s"
              isPending={isSigningOut}
              onClick={async () => {
                try {
                  setIsSigningOut(true);
                  await fetch('/auth/logout', { method: 'POST' });
                } finally {
                  window.location.href = '/';
                }
              }}
            >
              Sign out
            </Button>
          </div>
        ) : (
          <Link to="/auth">Sign in</Link>
        )}
      </Stack>
    </ResponsiveMobileAppHeader>
  );
}

export function FrontPage() {
  const data = useLoaderData<{ plans: SubscriptionPlan[] }>();

  const counter = useCounter();
  const reviewsQuery = useQuery(
    (signal) => {
      return fetch<ReviewRecord[]>('/reviews', {
        signal,
      }).then((response) => response.jsonData!);
    },
    [counter.value],
  );

  useEventSource<
    | { type: 'reviewsUpdated'; payload: never }
    | { type: 'foo'; payload: string }
  >('/api/v1/updates', {
    onMessage(message) {
      if (message.type === 'reviewsUpdated') {
        reviewsQuery.refetch();
      }
    },
    onError(error) {
      // eslint-disable-next-line no-console
      console.error(error);
    },
  });

  if (reviewsQuery.error) {
    throw reviewsQuery.error;
  }

  return (
    <ResponsiveMobileAppLayout header={<Header />}>
      <Helmet title="Home" />
      <SignedIn>
        <div className="dmk-padding-top-m">
          <SubscriptionBanner plans={data.plans} />
        </div>
      </SignedIn>
      <Stack className="dmk-margin-top-m" spacing="l">
        <VerifyEmailBanner />
        {reviewsQuery.data?.length === 0 && <div>No reviews</div>}
        {reviewsQuery.data?.map((review) => (
          <Panel key={review.id}>
            <h2 className="dmk-text-title2 dmk-margin-bottom-s">
              {review.title}
            </h2>
            <div>{review.content}</div>

            <Stack horizontal spacing="xs" className="dmk-margin-top-m">
              <ReviewEditorModal review={review} onSubmit={counter.increase} />
              <DeleteButton review={review} onSuccess={counter.increase} />
            </Stack>
          </Panel>
        ))}
      </Stack>

      <div className="dmk-padding-top-xl">
        <h2 className="dmk-text-title2 dmk-margin-bottom-m dmk-text-600">
          Add a review
        </h2>
        <ReviewEditor review={null} onSubmit={counter.increase} />
      </div>

      <div className="dmk-padding-top-xl">
        <TestErrorBoundary />
      </div>
    </ResponsiveMobileAppLayout>
  );
}

function DeleteButton({
  review,
  onSuccess,
}: {
  review: ReviewRecord;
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
          await fetch(`/reviews/${review.id}`, {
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

function ReviewEditor({
  onSubmit,
  review,
}: {
  onSubmit: () => void;
  review: ReviewRecord | null;
}) {
  const form = useForm(async (formData) => {
    const id = formData.get('_id');
    if (id) {
      await fetch(`/reviews/${id}`, {
        method: 'PUT',
        body: jsonStringifyFormData(formData),
      });
    } else {
      await fetch('/reviews', {
        method: 'POST',
        body: jsonStringifyFormData(formData),
      });
    }
    onSubmit();
  }, review);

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
          title={form.state === 'error' ? 'Failed to submit' : 'Thank you!'}
          onClose={form.resetState}
        />
      )}
      <Input
        type="hidden"
        name="_id"
        value={review?.id}
        style={{ display: 'none' }}
      />
      <Input
        type="text"
        name="title"
        label="Title"
        defaultValue={form.defaultValues?.title ?? ''}
      />
      <Input
        multiline
        name="content"
        label="Content"
        defaultValue={form.defaultValues?.content ?? ''}
      />
      <Button type="submit" disabled={form.isPending}>
        {review ? 'Update' : 'Publish'}
      </Button>
    </Stack>
  );
}

export function ReviewEditorModal({
  review,
  onSubmit,
}: {
  review: ReviewRecord | null;
  onSubmit: () => void;
}) {
  const modal = useModal();

  return (
    <>
      <Button onClick={modal.open} size="s">
        Edit
      </Button>
      {modal.isOpen && (
        <Modal title="Edit review" onDismiss={modal.dismiss}>
          <ReviewEditor
            review={review}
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
