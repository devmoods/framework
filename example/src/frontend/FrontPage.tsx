import {
  Alert,
  Badge,
  Divider,
  Button,
  Input,
  Loader,
  Modal,
  Panel,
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
import { SiteHeader } from './components/SiteHeader.js';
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
    <SiteHeader
      links={
        <>
          <a href="#reviews">Reviews</a>
          <a href="#write-a-review">Write a review</a>
        </>
      }
      action={
        <>
          {currentUser ? (
            <>
              {currentUser.subscriptionPlan === 'premium' && (
                <Badge pill>Premium</Badge>
              )}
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
            </>
          ) : (
            <Button as={Link} to="/auth" variant="outlined" size="s">
              Sign in
            </Button>
          )}
        </>
      }
    />
  );
}

export function FrontPage() {
  const data = useLoaderData<{ plans: SubscriptionPlan[] }>();
  const counter = useCounter();
  const reviewsQuery = useQuery(
    (signal) => {
      return fetch<ReviewRecord[]>('/reviews', { signal }).then(
        (response) => response.jsonData!,
      );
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
      // oxlint-disable-next-line no-console
      console.error(error);
    },
  });

  if (reviewsQuery.error) {
    throw reviewsQuery.error;
  }

  return (
    <ResponsiveMobileAppLayout header={<Header />} maxWidth="1120px">
      <Helmet title="Review board" />
      <div className="docs-shell">
        <Stack className="docs-content" spacing="xl" paddingBottom="xl">
          <section
            className="docs-intro"
            aria-labelledby="page-heading"
          >
            <p className="docs-overline">Example app</p>
            <h1 id="page-heading">Review board</h1>
            <p>Read reviews and add your own.</p>
            <Button as="a" href="#write-a-review">
              Write a review
            </Button>
          </section>

          <Divider horizontal />
          <VerifyEmailBanner />

          <Stack
            as="section"
            id="reviews"
            spacing="l"
            aria-labelledby="reviews-heading"
          >
            <div className="docs-section-heading">
              <h2 id="reviews-heading">Reviews</h2>
              {reviewsQuery.data && (
                <span>{reviewsQuery.data.length} total</span>
              )}
            </div>
            {reviewsQuery.loading && !reviewsQuery.data && (
              <Stack horizontal spacing="s" alignItems="center" role="status">
                <Loader inline /> Loading reviews…
              </Stack>
            )}
            {reviewsQuery.data?.length === 0 && (
              <Panel padding="l" elevation="0">
                <p>No reviews yet.</p>
              </Panel>
            )}
            {reviewsQuery.data?.map((review) => (
              <Panel as="article" key={review.id} padding="l" elevation="0">
                <Stack spacing="m">
                  <h3 className="review-title">
                    {review.title || 'Untitled review'}
                  </h3>
                  <p className="review-copy">{review.content}</p>
                  <Stack horizontal spacing="s" className="review-actions">
                    <ReviewEditorModal
                      review={review}
                      onSubmit={counter.increase}
                    />
                    <DeleteButton
                      review={review}
                      onSuccess={counter.increase}
                    />
                  </Stack>
                </Stack>
              </Panel>
            ))}
          </Stack>

          <SignedIn>
            <SubscriptionBanner plans={data.plans} />
          </SignedIn>

          <Divider horizontal />
          <Stack
            as="section"
            id="write-a-review"
            spacing="l"
            aria-labelledby="write-heading"
          >
            <h2 id="write-heading">Write a review</h2>
            <Panel padding="l" elevation="0">
              <ReviewEditor review={null} onSubmit={counter.increase} />
            </Panel>
          </Stack>

          <footer className="docs-footer">
            <span>express-extras example app</span>
            <details>
              <summary>Developer tools</summary>
              <TestErrorBoundary />
            </details>
          </footer>
        </Stack>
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
          await fetch(`/reviews/${review.id}`, { method: 'DELETE' });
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
          title={form.state === 'error' ? 'Failed to submit' : 'Review saved'}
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
