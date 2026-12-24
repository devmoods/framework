import {
  Alert,
  Button,
  ListGroup,
  ListGroupItem,
  Stack,
  useToast,
} from '@devmoods/ui';
import { useEffect, useState } from 'react';

import { type Session } from '../../api/sessions.js';
import { describeUserAgent } from '../../shared/userAgent.js';
import { api, getErrorMessage } from '../api.js';
import { useIsOnline, useRequest } from '../hooks.js';

const dateFormat = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
});

const getSessions = () => api<Session[]>('GET', '/sessions');

/** Where the user is logged in. Only the server knows, so not offline. */
export function Devices() {
  const isOnline = useIsOnline();
  const toast = useToast();
  const [sessions, setSessions] = useState<Session[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOnline) {
      return;
    }
    let isGone = false;
    getSessions().then(
      (loaded) => {
        if (!isGone) {
          setSessions(loaded);
          setLoadError(null);
        }
      },
      (error: unknown) => {
        if (!isGone) {
          setLoadError(getErrorMessage(error));
        }
      },
    );
    return () => {
      isGone = true;
    };
  }, [isOnline]);

  const end = useRequest(async (path: string) => {
    await api('DELETE', path);
    setSessions(await getSessions());
    toast({ title: 'Logged out there', intent: 'success' });
  });

  const error = end.error ?? loadError;

  return (
    <section aria-labelledby="devices">
      <h2 id="devices">Where you are logged in</h2>
      <Stack spacing="s">
        {error && <Alert intent="error" title={error} />}
        {isOnline ? (
          <>
            <ListGroup>
              {sessions.map((session) => (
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
                        disabled={end.isPending}
                        onClick={() => void end.run(`/sessions/${session.id}`)}
                      >
                        Log out
                      </Button>
                    )
                  }
                />
              ))}
            </ListGroup>
            <Button
              variant="outlined"
              isPending={end.isPending}
              onClick={() => void end.run('/sessions')}
            >
              Log out everywhere else
            </Button>
          </>
        ) : (
          <p className="dmk-text-muted">You need to be online for this.</p>
        )}
      </Stack>
    </section>
  );
}
