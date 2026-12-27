import { Alert, Button, Stack, useQuery } from '@devmoods/ui';
import { Link, useNavigate, useParams } from 'react-router';

import { api } from '../api.js';
import { useRequest } from '../hooks.js';
import { syncEverything } from '../trips.js';

export function JoinPage() {
  const { token = '' } = useParams<'token'>();
  const navigate = useNavigate();

  const invite = useQuery(
    () =>
      api<{ tripName: string; invitedBy: string }>('GET', `/invites/${token}`),
    [token],
    // The button joins the trip of the new link, so do not show the old one
    { keepData: false },
  );
  const join = useRequest(async () => {
    const { tripId } = await api<{ tripId: string }>(
      'POST',
      `/invites/${token}/accept`,
    );
    await syncEverything();
    await navigate(`/trips/${tripId}`, { replace: true });
  });

  return (
    <main className="login">
      <Stack>
        {invite.error ? (
          <Alert intent="error" title="You can not use this invitation">
            It is too old, or you are offline.
          </Alert>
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
