import { Alert, Button, LoadError, Stack, useQuery } from '@devmoods/ui';
import { Link, useNavigate, useParams } from 'react-router';

import { api, getErrorMessage, getStatus } from '../api.js';
import { usePreloadCsrfToken, useRequest } from '../hooks.js';
import { syncJoinedTrip } from '../trips.js';

export function JoinPage() {
  const { token = '' } = useParams<'token'>();
  const navigate = useNavigate();
  usePreloadCsrfToken();

  const invite = useQuery(
    () =>
      api<{ tripName: string; invitedBy: string }>('GET', `/invites/${token}`),
    [token],
    // The button joins the trip of the new link, so do not show the old one
    { keepData: false },
  );
  // Too old, or it never was one. To try again does not help.
  const isGone = getStatus(invite.lastError) === 404;

  const join = useRequest(async () => {
    const { tripId } = await api<{ tripId: string }>(
      'POST',
      `/invites/${token}/accept`,
    );
    await syncJoinedTrip(tripId);
    await navigate(`/trips/${tripId}`, { replace: true });
  });

  return (
    <main className="login">
      <Stack>
        {invite.lastError ? (
          <LoadError
            titleAs="h1"
            title={
              isGone
                ? 'You can not use this invitation'
                : 'Could not open the invitation'
            }
            description={getErrorMessage(invite.lastError)}
            onRetry={isGone ? undefined : invite.refetch}
            isPending={invite.loading}
          />
        ) : invite.data ? (
          <>
            <h1>{invite.data.tripName}</h1>
            <p>{invite.data.invitedBy} wants you to come along.</p>
            {join.error && <Alert intent="error" title={join.error} />}
            <Button isPending={join.isPending} onClick={() => void join.run()}>
              Join the trip
            </Button>
          </>
        ) : (
          <p role="status">Opening the invitation…</p>
        )}
        <Link to="/">My trips</Link>
      </Stack>
    </main>
  );
}
