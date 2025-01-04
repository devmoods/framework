import {
  Alert,
  Button,
  Divider,
  Input,
  Loader,
  requiredProp,
  Stack,
  Switch,
  useMutation,
  useQuery,
} from '@devmoods/ui';
import {
  Link,
  Navigate,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router';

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
      <Stack spacing="s">
        <h2 className="dmk-text-title2 dmk-text-600">Reset password</h2>
        <p className="dmk-text-muted">
          We'll send you a link on email. Use it to reset your password.
        </p>
      </Stack>
      <Stack as="form" action={form.action} className="dmk-margin-top-m">
        {form.state.state === 'success' && (
          <Alert intent="success" title="Email sent">
            Follow the link in the email we sent you
          </Alert>
        )}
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
  const navigate = useNavigate();
  const form = useForm(
    async (formData) => {
      await fetch('/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: formData.get('email'),
          password: formData.get('password'),
        }),
      });

      navigate('/', { replace: true });
    },
    { email: '', password: '' },
  );

  return (
    <>
      <Stack spacing="s">
        <h2 className="dmk-text-title2 dmk-text-600">Login</h2>
        <p className="dmk-text-muted">Sign in using your credentials</p>
      </Stack>
      <Stack as="form" action={form.action} className="dmk-margin-top-m">
        {form.hasErrors && (
          <Alert
            intent="error"
            title="Invalid username or password"
            onClose={form.resetState}
          />
        )}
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
        <div className="dmk-padding-m">
          <Divider horizontal title="or continue with" />
        </div>
        <Button>Send a magic link</Button>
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
  const navigate = useNavigate();
  const form = useForm(
    async (formData) => {
      await fetch('/users', {
        method: 'POST',
        body: JSON.stringify({
          email: formData.get('email'),
          password: formData.get('password'),
        }),
      });

      navigate('/');
    },
    { email: '', password: '' },
  );

  return (
    <>
      <Stack spacing="s">
        <h2 className="dmk-text-title2 dmk-text-600">Sign up</h2>
        <p className="dmk-text-muted">Create a new account</p>
      </Stack>
      <Stack as="form" action={form.action} className="dmk-margin-top-m">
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
        <Switch name="acceptTerms">
          I accept the <Link to="/">terms of service</Link>
        </Switch>
        <Button type="submit" disabled={form.isPending}>
          Sign up
        </Button>
      </Stack>
    </>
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
      <Stack spacing="s">
        <h2 className="dmk-text-title2 dmk-text-600">Create a new password</h2>
        <p className="dmk-text-muted">
          From now on you'll sign in using this password
        </p>
      </Stack>
      <Stack as="form" action={form.action} className="dmk-margin-top-m">
        <input name="token" type="hidden" value={token} />
        <Input name="password" type="password" label="New password" required />
        <Button type="submit" disabled={form.isPending}>
          Update password
        </Button>
      </Stack>
      <div className="dmk-margin-top-xl">
        <Link to="..">Back to login</Link>
      </div>
    </>
  );
}
