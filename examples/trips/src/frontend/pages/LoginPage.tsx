import { getSafeNext } from '@devmoods/express-extras/client';
import { Alert, Button, Input, Stack } from '@devmoods/ui';
import { useEffect, useState, type ReactNode, type SubmitEvent } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router';

import { logInWithCode, logInWithToken, requestCode } from '../account.js';
import { csrfFetch } from '../api.js';
import { useRequest } from '../hooks.js';

function Frame({ children }: { children: ReactNode }) {
  useEffect(() => {
    // The first POST shares this request or retries it if it already failed.
    if (navigator.onLine) {
      void csrfFetch.preloadToken().catch(() => {});
    }
  }, []);

  return (
    <main className="login">
      <img src="/icon.svg" alt="" width={72} height={72} />
      <h1>Sekk</h1>
      <p className="dmk-text-muted">
        Plan trips together, also without coverage.
      </p>
      {children}
    </main>
  );
}

/** Where to go after login. Always a page on this site. */
function useNext() {
  const [searchParams] = useSearchParams();
  return getSafeNext(searchParams.get('next'));
}

export function LoginPage() {
  const navigate = useNavigate();
  const next = useNext();
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [challengeId, setChallengeId] = useState<string | null>(null);

  const request = useRequest(async () => {
    setChallengeId(await requestCode(email));
  });
  const logIn = useRequest(async () => {
    await logInWithCode(challengeId!, otp);
    await navigate(next, { replace: true });
  });

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void (challengeId ? logIn.run() : request.run());
  };

  return (
    <Frame>
      <Stack as="form" onSubmit={submit}>
        {challengeId ? (
          <>
            {logIn.error && (
              <Alert intent="error" title="The code is wrong or too old" />
            )}
            <Input
              key="otp"
              autoFocus
              label={`The code we sent to ${email}`}
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]{6}"
              required
              value={otp}
              onChange={(event) => setOtp(event.target.value)}
            />
            <Button type="submit" isPending={logIn.isPending}>
              Log in
            </Button>
            <Button
              variant="text"
              intent="neutral"
              onClick={() => setChallengeId(null)}
            >
              Use another email
            </Button>
          </>
        ) : (
          <>
            {request.error && <Alert intent="error" title={request.error} />}
            <Input
              key="email"
              type="email"
              label="Email"
              hint="We send you a code. No password needed."
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.target.value)}
            />
            <Button type="submit" isPending={request.isPending}>
              Send code
            </Button>
          </>
        )}
      </Stack>
    </Frame>
  );
}

/** The link in the email. A button, since the link only works once. */
export function LoginLinkPage() {
  const { token = '' } = useParams<'token'>();
  const navigate = useNavigate();
  const logIn = useRequest(async () => {
    await logInWithToken(token);
    await navigate('/', { replace: true });
  });

  return (
    <Frame>
      {logIn.error && <Alert intent="error" title={logIn.error} />}
      <Button isPending={logIn.isPending} onClick={() => void logIn.run()}>
        Log in
      </Button>
    </Frame>
  );
}
