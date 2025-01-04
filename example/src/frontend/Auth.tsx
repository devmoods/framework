import {
  Alert,
  Button,
  Input,
  Loader,
  requiredProp,
  Stack,
  useMutation,
  useQuery,
} from '@devmoods/ui';
import { Link, Navigate, useParams, useSearchParams } from 'react-router';

import { fetch } from './fetch.js';
import { useForm } from './useForm.js';

export function ForgotPassword() {
  const form = useForm(async (formData) => {
    return fetch('/auth/reset', {
      method: 'POST',
      body: JSON.stringify({
        email: formData.get('email'),
      }),
    });
  });

  return (
    <>
      <Stack as="form" action={form.action}>
        <Input name="email" type="email" label="Email" required />
        <Button type="submit" disabled={form.isPending}>
          Send reset email
        </Button>
      </Stack>
      <div className="dmk-margin-top-xl">
        <Link to="..">Back to login</Link>
      </div>
    </>
  );
}

export function VerifyEmail() {
  const [queryParams] = useSearchParams();
  const tokenParam = queryParams.get('token') ?? '';
  const [token, email] = atob(tokenParam).split(':');

  const result = useQuery(
    async (signal) => {
      return fetch(`/auth/verify-email`, {
        signal,
        headers: {
          'Content-type': 'application/json',
        },
        method: 'POST',
        body: JSON.stringify({ token, email }),
      });
    },
    [token, email],
  );

  const [mutationResult, execute] = useMutation(async () => {
    return fetch('/auth/verify-email-request', {
      method: 'POST',
      body: JSON.stringify({
        email,
      }),
    });
  });

  if (result.error) {
    return (
      <Stack>
        <Alert intent="error" title="Invalid token">
          The token is invalid or has expired.
        </Alert>
        <Button onClick={execute} disabled={mutationResult.loading}>
          Send new verification email
        </Button>
      </Stack>
    );
  }

  if (result.loading || result.data == null) {
    return (
      <div>
        <Loader />
      </div>
    );
  }

  return (
    <Stack>
      <Alert intent="success" title="Account verified!">
        Your account is now verified.
      </Alert>
      <Button as={Link} to="/">
        Login now
      </Button>
    </Stack>
  );
}

export function Login() {
  const form = useForm(
    async (formData) => {
      return fetch('/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: formData.get('email'),
          password: formData.get('password'),
        }),
      });
    },
    { email: '', password: '' },
  );

  if (form.state.state === 'success') {
    return <Navigate replace to="/" />;
  }

  return (
    <>
      <Stack as="form" action={form.action}>
        <Input
          name="email"
          type="text"
          label="Email"
          required
          defaultValue={form.state.defaultValues?.email}
        />
        <Input
          name="password"
          type="password"
          label="Password"
          required
          defaultValue={form.state.defaultValues?.password}
        />
        <Button type="submit" disabled={form.isPending}>
          Login
        </Button>
        <Button as={Link} to="signup" variant="outlined">
          Sign up
        </Button>
      </Stack>
      <div className="dmk-margin-top-xl">
        <Link to="forgot">Forgotten password?</Link>
      </div>
    </>
  );
}

export function SignUp() {
  const form = useForm(
    async (formData) => {
      return fetch('/users', {
        method: 'POST',
        body: JSON.stringify({
          email: formData.get('email'),
          password: formData.get('password'),
        }),
      });
    },
    { email: '', password: '' },
  );

  return (
    <Stack as="form" action={form.action}>
      {form.state.state === 'error' && (
        <Alert intent="error" title="Failed to sign up" />
      )}
      <Input
        name="email"
        type="text"
        label="Email"
        defaultValue={form.state.defaultValues?.email}
        required
      />
      <Input
        name="password"
        type="password"
        label="Password"
        defaultValue={form.state.defaultValues?.password}
        required
      />
      <Button type="submit" disabled={form.isPending}>
        Sign up
      </Button>
    </Stack>
  );
}

export function ChooseNewPassword() {
  const { token = requiredProp() } = useParams<'token'>();

  const result = useQuery(
    async (signal) => {
      return fetch(`/auth/reset/${token}`, { signal });
    },
    [token],
  );

  const form = useForm(async (formData) => {
    return fetch('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({
        token,
        password: formData.get('password'),
      }),
    });
  });

  if (result.error) {
    return (
      <Alert intent="error" title="Invalid token">
        The token is invalid or has expired.
      </Alert>
    );
  }

  if (result.loading || result.data == null) {
    return (
      <div>
        <Loader />
      </div>
    );
  }

  if (form.state.state === 'success') {
    return <Navigate replace to="/auth" state={{ passwordChanged: true }} />;
  }

  return (
    <>
      <Stack as="form" action={form.action}>
        <input name="token" type="hidden" value={token} />
        <Input name="password" type="password" label="New password" />
        <Button type="submit" disabled={form.isPending}>
          Save changes
        </Button>
      </Stack>
      <div className="dmk-margin-top-xl">
        <Link to="..">Back to login</Link>
      </div>
    </>
  );
}
