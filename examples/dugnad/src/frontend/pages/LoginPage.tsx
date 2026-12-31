import {
  Alert,
  Button,
  Input,
  OtpInput,
  Stack,
  Text,
  useMutation,
} from '@devmoods/ui';
import { useEffect, useState, type ReactNode, type SubmitEvent } from 'react';
import { useParams } from 'react-router';

import { api, getErrorMessage, preloadCsrfToken } from '../api.js';
import {
  getPasskeyErrorMessage,
  logInWithPasskey,
  supportsPasskeys,
} from '../passkeys.js';

function Frame({ children }: { children: ReactNode }) {
  return (
    <Stack as="main" className="login" spacing="m">
      <img src="/icon.svg" alt="" width={64} height={64} />
      <Text as="h1" variant="title1">
        Dugnad
      </Text>
      <Text muted>Share the work in your housing co-op.</Text>
      {children}
    </Stack>
  );
}

/**
 * After a login the whole app loads again, with a fate client of its own.
 * The login is shown on the page that was asked for, so stay there. The link
 * in the email goes to `/login/:token`, which is not a page to stay on.
 */
function reload() {
  const { pathname, search } = window.location;
  window.location.assign(
    pathname.startsWith('/login') ? '/' : pathname + search,
  );
}

// Give the browser time to cache the script while we wait for the code or
// passkey. After login the new page tries again and shows any load error.
function preloadPages() {
  void import('../LoggedIn.js').catch(() => {});
}

/** For those who added a passkey on the page "My tasks". */
function PasskeyLogin() {
  const logIn = useMutation(async () => {
    preloadPages();
    await logInWithPasskey();
    reload();
  });

  return (
    <>
      {logIn.error != null && (
        <Alert intent="error" title={getPasskeyErrorMessage(logIn.error)} />
      )}
      <Button
        variant="outlined"
        isPending={logIn.isPending}
        onClick={() => void logIn.mutate(undefined).catch(() => {})}
      >
        Log in with a passkey
      </Button>
    </>
  );
}

export function LoginPage() {
  const [email, setEmail] = useState('');
  const [otp, setOtp] = useState('');
  const [challengeId, setChallengeId] = useState<string | null>(null);

  const request = useMutation(async () => {
    const { challengeId: id } = await api<{ challengeId: string }>(
      'POST',
      '/auth/passwordless/request-token',
      { email },
    );
    setChallengeId(id);
    preloadPages();
  });
  const logIn = useMutation(async (code: string) => {
    await api('POST', '/auth/passwordless/login', {
      type: 'otp',
      challengeId,
      otp: code,
    });
    reload();
  });

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void (challengeId ? logIn.mutate(otp) : request.mutate(undefined)).catch(
      () => {},
    );
  };

  return (
    <Frame>
      <Stack as="form" onSubmit={submit} spacing="m">
        {challengeId ? (
          <>
            {logIn.error != null && (
              <Alert intent="error" title="The code is wrong or too old" />
            )}
            <OtpInput
              label={`The code we sent to ${email}`}
              value={otp}
              onChange={(event) => setOtp(event.currentTarget.value)}
              onComplete={(code) => void logIn.mutate(code).catch(() => {})}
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
            {request.error != null && (
              <Alert intent="error" title={getErrorMessage(request.error)} />
            )}
            <Input
              type="email"
              label="Email"
              hint="We send you a code. No password needed."
              autoComplete="email"
              required
              value={email}
              onChange={(event) => setEmail(event.currentTarget.value)}
            />
            <Button type="submit" isPending={request.isPending}>
              Send code
            </Button>
          </>
        )}
      </Stack>
      {!challengeId && supportsPasskeys() && <PasskeyLogin />}
    </Frame>
  );
}

/** The link in the email. A button, since the link only works once. */
export function LoginLinkPage() {
  const { token = '' } = useParams<'token'>();

  // This page is not in `RequireSession`, which does it for the other pages.
  useEffect(preloadCsrfToken, []);

  const logIn = useMutation(async () => {
    await api('POST', '/auth/passwordless/login', { type: 'token', token });
    reload();
  });

  return (
    <Frame>
      {logIn.error != null && (
        <Alert intent="error" title={getErrorMessage(logIn.error)} />
      )}
      <Button
        isPending={logIn.isPending}
        onClick={() => void logIn.mutate(undefined).catch(() => {})}
      >
        Log in
      </Button>
    </Frame>
  );
}
