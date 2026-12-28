import {
  Alert,
  Button,
  ListGroup,
  ListGroupItem,
  LoadError,
  Stack,
  useQuery,
  useToast,
} from '@devmoods/ui';

import { type Session } from '../../api/sessions.js';
import { describeUserAgent } from '../../shared/userAgent.js';
import { api, getErrorMessage } from '../api.js';
import { useIsOnline, useRequest } from '../hooks.js';

const dateFormat = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

/** Where the user is logged in. Only the server knows, so not offline. */
export function Devices() {
  const isOnline = useIsOnline();

  return (
    <section aria-labelledby="devices">
      <h2 id="devices">Where you are logged in</h2>
      {isOnline ? (
        <Sessions />
      ) : (
        <p className="dmk-text-muted">You need to be online for this.</p>
      )}
    </section>
  );
}

function Sessions() {
  const toast = useToast();
  const sessions = useQuery(() => api<Session[]>('GET', '/sessions'), []);

  const end = useRequest(async (path: string) => {
    await api('DELETE', path);
    sessions.refetch();
    toast({ title: 'Logged out there', intent: 'success' });
  });

  return (
    <Stack spacing="s">
      {end.error && <Alert intent="error" title={end.error} />}
      {sessions.lastError && (
        <LoadError
          size="s"
          titleAs="h3"
          title="Could not load the list"
          description={getErrorMessage(sessions.lastError)}
          onRetry={sessions.refetch}
          isPending={sessions.loading}
        />
      )}
      {sessions.data && (
        <ListGroup>
          {sessions.data.map((session) => (
            <ListGroupItem
              key={session.id}
              title={
                describeUserAgent(session.userAgent) +
                (session.isCurrent ? ' (this device)' : '')
              }
              description={[
                `Since ${dateFormat.format(new Date(session.startedAt))}`,
                session.ip,
              ]
                .filter(Boolean)
                .join(', ')}
              end={
                !session.isCurrent && (
                  <Button
                    variant="text"
                    size="s"
                    intent="danger"
                    aria-label={`Log out ${describeUserAgent(session.userAgent)}`}
                    // While a new list loads, this one may be logged out already
                    disabled={end.isPending || sessions.loading}
                    onClick={() => void end.run(`/sessions/${session.id}`)}
                  >
                    Log out
                  </Button>
                )
              }
            />
          ))}
        </ListGroup>
      )}
      <Button
        variant="outlined"
        isPending={end.isPending}
        onClick={() => void end.run('/sessions')}
      >
        Log out everywhere else
      </Button>
    </Stack>
  );
}
