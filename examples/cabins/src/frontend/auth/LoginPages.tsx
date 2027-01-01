import { Alert, Button, Divider, Input, Stack } from '@devmoods/ui';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router';

import { useAuthLink, useNext } from './AuthContext.js';

import { type PostAuthPasswordlessRequestTokenResponse } from '../../types/api-gen/types.gen.js';
import { SignInWithGoogleButton } from '../components/SignInWithGoogleButton.js';
import { fetch } from '../fetch.js';
import { useForm } from '../useForm.js';

/** A full page load, so the server renders the page for the new user. */
function leave(to: string) {
  window.location.href = to;
}

export function LoginPage() {
  const { type = 'password' } = useParams<'type'>();
  const [searchParams] = useSearchParams();
  const authLink = useAuthLink();
  return (
    <Stack spacing="m">
      <h1>Log in</h1>
      {searchParams.get('error') === 'google_login' && (
        <Alert intent="error" title="You were not logged in with Google" />
      )}
      {type === 'magic-link' ? <MagicLinkForm /> : <PasswordForm />}
      <Divider horizontal title="or" />
      <SignInWithGoogleButton />
      <p>
        New here? <Link to={authLink('/auth/signup')}>Create an account</Link>
      </p>
    </Stack>
  );
}

function PasswordForm() {
  const next = useNext();
  const authLink = useAuthLink();
  const form = useForm(async ({ email, password }) => {
    await fetch('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    leave(next);
  });

  return (
    <Stack as="form" action={form.action}>
      {form.state === 'error' && <Alert intent="error" title={form.error} />}
      <Input
        name="email"
        type="email"
        label="Email"
        autoComplete="email"
        minLength={4}
        required
        defaultValue={form.values.email}
      />
      <Input
        name="password"
        type="password"
        label="Password"
        autoComplete="current-password"
        minLength={8}
        required
      />
      <Button type="submit" isPending={form.isPending}>
        Log in
      </Button>
      <Stack horizontal justifyContent="space-between" wrap>
        <Link to={authLink('/auth/login/magic-link')}>
          Log in without password
        </Link>
        <Link to={authLink('/auth/forgot')}>Forgot your password?</Link>
      </Stack>
    </Stack>
  );
}

function MagicLinkForm() {
  const navigate = useNavigate();
  const next = useNext();
  const authLink = useAuthLink();
  const form = useForm(async ({ email }) => {
    const response = await fetch<PostAuthPasswordlessRequestTokenResponse>(
      '/auth/passwordless/request-token',
      { method: 'POST', body: JSON.stringify({ email, next }) },
    );
    const search = new URLSearchParams({
      challengeId: response.jsonData!.challengeId,
      next,
    });
    await navigate(`/auth/magic-link/otp?${search}`);
  });

  return (
    <Stack as="form" action={form.action}>
      <p className="dmk-text-muted">
        We send you an email with a link and a code.
      </p>
      {form.state === 'error' && <Alert intent="error" title={form.error} />}
      <Input
        name="email"
        type="email"
        label="Email"
        autoComplete="email"
        required
        defaultValue={form.values.email}
      />
      <Button type="submit" isPending={form.isPending}>
        Send email
      </Button>
      <Link to={authLink('/auth/login')}>Log in with password</Link>
    </Stack>
  );
}

export function OtpPage() {
  const [searchParams] = useSearchParams();
  const challengeId = searchParams.get('challengeId');
  const next = useNext();
  const authLink = useAuthLink();
  const form = useForm(async ({ otp }) => {
    await fetch('/auth/passwordless/login', {
      method: 'POST',
      body: JSON.stringify({ type: 'otp', challengeId, otp }),
    });
    leave(next);
  });

  return (
    <Stack spacing="m">
      <h1>Check your email</h1>
      <p className="dmk-text-muted">
        If you have an account, we have sent you a code. Enter it here, or
        follow the link in the email.
      </p>
      <Stack as="form" action={form.action}>
        {form.state === 'error' && (
          <Alert intent="error" title="The code is wrong or too old" />
        )}
        <Input
          name="otp"
          label="Code"
          inputMode="numeric"
          autoComplete="one-time-code"
          pattern="[0-9]{6}"
          required
        />
        <Button type="submit" isPending={form.isPending}>
          Log in
        </Button>
      </Stack>
      <Link to={authLink('/auth/login/magic-link')}>Send a new code</Link>
    </Stack>
  );
}

export function MagicLinkPage() {
  const { token = '' } = useParams<'token'>();
  const next = useNext();
  const authLink = useAuthLink();

  // A button and not an effect: email scanners open links, and the token
  // only works once.
  const form = useForm(async () => {
    await fetch('/auth/passwordless/login', {
      method: 'POST',
      body: JSON.stringify({ type: 'token', token }),
    });
    leave(next);
  });

  return (
    <Stack as="form" action={form.action}>
      <h1>Welcome back</h1>
      {form.state === 'error' && (
        <Alert intent="error" title="The link is used or too old">
          <Link to={authLink('/auth/login/magic-link')}>Get a new one</Link>
        </Alert>
      )}
      <Button type="submit" isPending={form.isPending}>
        Log in
      </Button>
    </Stack>
  );
}

export function ForgotPasswordPage() {
  const authLink = useAuthLink();
  const form = useForm(({ email }) =>
    fetch('/auth/reset', { method: 'POST', body: JSON.stringify({ email }) }),
  );

  return (
    <Stack spacing="m">
      <h1>Reset your password</h1>
      <p className="dmk-text-muted">
        We email you a link you can use to pick a new one.
      </p>
      <Stack as="form" action={form.action}>
        {form.state === 'success' && (
          <Alert intent="success" title="Email sent">
            If you have an account, the link is in your inbox.
          </Alert>
        )}
        {form.state === 'error' && <Alert intent="error" title={form.error} />}
        <Input
          name="email"
          type="email"
          label="Email"
          autoComplete="email"
          required
          defaultValue={form.values.email}
        />
        <Button type="submit" isPending={form.isPending}>
          Send link
        </Button>
      </Stack>
      <Link to={authLink('/auth/login')}>Back to login</Link>
    </Stack>
  );
}

export function NewPasswordPage() {
  const { token = '' } = useParams<'token'>();
  const form = useForm(async ({ password }) => {
    await fetch('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ token, password }),
    });
    leave('/auth/login');
  });

  return (
    <Stack spacing="m">
      <h1>Pick a new password</h1>
      <Stack as="form" action={form.action}>
        {form.state === 'error' && (
          <Alert intent="error" title="The link is used or too old">
            <Link to="/auth/forgot">Get a new one</Link>
          </Alert>
        )}
        <Input
          name="password"
          type="password"
          label="New password"
          autoComplete="new-password"
          minLength={8}
          required
        />
        <Button type="submit" isPending={form.isPending}>
          Save
        </Button>
      </Stack>
    </Stack>
  );
}

export function VerifyEmailPage() {
  const [searchParams] = useSearchParams();

  // A button here too: else an email scanner could verify the address
  const form = useForm(async () => {
    const [token, email] = atob(searchParams.get('token') ?? '').split(':');
    await fetch('/auth/verify-email', {
      method: 'POST',
      body: JSON.stringify({ token, email }),
    });
  });

  if (form.state === 'success') {
    return (
      <Stack>
        <Alert intent="success" title="Your email is verified" />
        <Button as="a" href="/cabins">
          Find a cabin
        </Button>
      </Stack>
    );
  }

  return (
    <Stack as="form" action={form.action} className="narrow">
      <h1>Is this your address?</h1>
      <p className="dmk-text-muted">
        Only verify it if you made the account yourself.
      </p>
      {form.state === 'error' && (
        <Alert intent="error" title="The link is used or too old">
          Log in to get a new one.
        </Alert>
      )}
      <Button type="submit" isPending={form.isPending}>
        Verify my email
      </Button>
    </Stack>
  );
}
