import {
  Alert,
  Button,
  Divider,
  Input,
  Loader,
  NumberInput,
  ProgressBar,
  requiredProp,
  Stack,
  Switch,
  useInputState,
  useMutation,
  useQuery,
} from '@devmoods/ui';
import {
  createContext,
  lazy,
  Suspense,
  use,
  type ComponentType,
  type ComponentProps,
  type ReactNode,
} from 'react';
import {
  Link,
  Navigate,
  useNavigate,
  useParams,
  useSearchParams,
} from 'react-router';

import { SignInWithGoogleButton } from './components/SignInWithGoogleButton.js';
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
          We'll send you a link on email. Use it to set a new password.
        </p>
      </Stack>
      <Stack as="form" action={form.action} className="dmk-margin-top-m">
        {form.state === 'success' && (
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
        <Link to="../login/password">&larr; Back to login</Link>
      </div>
    </>
  );
}

export function useSendVerificationEmailMutation(
  email: string | null | undefined,
) {
  return useMutation(async () => {
    if (!email) {
      throw new Error('Email is required');
    }
    return fetch('/auth/verify-email-request', {
      method: 'POST',
      body: JSON.stringify({
        email,
      }),
    });
  });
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

  const sendVerificationEmailMutation = useSendVerificationEmailMutation(email);

  if (result.error) {
    return (
      <Stack>
        <Alert intent="error" title="Invalid token">
          The token is invalid or has expired.
        </Alert>
        <Button
          onClick={sendVerificationEmailMutation.mutate}
          isPending={sendVerificationEmailMutation.isPending}
        >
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
      <Button as="a" href="/">
        Login now
      </Button>
    </Stack>
  );
}

export function Login() {
  const { type = 'password' } = useParams<'type'>();
  return (
    <>
      <Stack spacing="m">
        <h2 className="dmk-text-title2 dmk-text-600">Login</h2>
        <p className="dmk-text-muted">
          Sign in using the email you signed up with.
        </p>
        {type === 'password' ? <PasswordLoginForm /> : <MagicLinkLoginForm />}
        <div className="dmk-padding-m">
          <Divider horizontal title="or continue with" />
        </div>
        <Button as={Link} to="../signup" variant="contained">
          Sign up
        </Button>
        <SignInWithGoogleButton />
      </Stack>
    </>
  );
}

export function MagicLinkLoginForm() {
  const navigate = useNavigate();
  const form = useForm(
    async (formData) => {
      const response = await fetch<{ challengeId: string }>(
        '/auth/passwordless/request-token',
        {
          method: 'POST',
          body: JSON.stringify({
            email: formData.get('email'),
          }),
        },
      );

      const challengeId = response.jsonData!.challengeId;
      try {
        window.sessionStorage.setItem('passwordless.challengeId', challengeId);
      } catch {
        // ignore storage errors
      }

      navigate(`/auth/magic-link/otp?challengeId=${challengeId}`);
    },
    { email: '', password: '' },
  );

  return (
    <Stack as="form" action={form.action} className="dmk-margin-top-m">
      {form.state === 'success' && (
        <Alert intent="success" title="Link sent">
          Check your email
        </Alert>
      )}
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
        defaultValue={form.defaultValues?.email}
      />
      <Stack horizontal>
        <Button type="submit" disabled={form.isPending}>
          Send link
        </Button>
        <Button as={Link} to="../login/password" variant="outlined">
          Use password
        </Button>
      </Stack>
    </Stack>
  );
}

export function PasswordLoginForm() {
  const form = useForm(
    async (formData) => {
      await fetch('/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: formData.get('email'),
          password: formData.get('password'),
        }),
      });

      window.location.href = '/';
    },
    { email: '', password: '' },
  );

  return (
    <Stack as="form" action={form.action} className="dmk-margin-top-m">
      {form.hasErrors && (
        <Alert
          intent="error"
          title="Invalid username or password"
          onClose={form.resetState}
        />
      )}
      <Input
        ref={(r) => {
          if (r?.value.length === 0) {
            r.focus();
          }
        }}
        name="email"
        type="text"
        label="Email"
        required
        defaultValue={form.defaultValues?.email}
      />
      <Input
        name="password"
        type="password"
        label="Password"
        required
        defaultValue={form.defaultValues?.password}
      />

      <Stack horizontal>
        <Button type="submit" disabled={form.isPending}>
          Login
        </Button>
        <Button as={Link} to="../login/magic-link" variant="outlined">
          Use magic link
        </Button>
      </Stack>

      <Link to="../forgot">Forgotten password?</Link>
    </Stack>
  );
}

export function SignUp() {
  const form = useForm(
    async (formData) => {
      await fetch('/users', {
        method: 'POST',
        body: JSON.stringify({
          email: formData.get('email'),
          password: formData.get('password'),
          name: formData.get('name'),
        }),
      });

      window.location.href = '/auth/login';
    },
    { email: '', password: '', name: '' },
  );

  return (
    <>
      <Stack spacing="m">
        <h2 className="dmk-text-title2 dmk-text-600">Sign up</h2>
        <p className="dmk-text-muted">
          Create a new account. <Link to="../login">I already have one.</Link>
        </p>
        <SignInWithGoogleButton />
        <div className="dmk-padding-m">
          <Divider horizontal title="or sign up" />
        </div>
      </Stack>
      <Stack />
      <Stack as="form" action={form.action} className="dmk-margin-top-m">
        {form.state === 'error' && (
          <Alert intent="error" title="Failed to sign up" />
        )}
        <Input
          autoFocus
          name="name"
          type="text"
          label="Your name"
          defaultValue={form.defaultValues?.name}
          required
        />
        <Input
          name="email"
          type="text"
          label="Email"
          defaultValue={form.defaultValues?.email}
          required
        />
        <PasswordInput
          name="password"
          type="password"
          label="Password"
          defaultValue={form.defaultValues?.password}
          required
        />
        <Switch name="acceptTerms">
          I accept the <Link to="/">terms of service</Link>
        </Switch>
        <Button type="submit" disabled={form.isPending}>
          Sign up
        </Button>
      </Stack>
      <div className="dmk-margin-top-xl">
        <Link to="../login">&larr; Back to login</Link>
      </div>
    </>
  );
}

const PasswordStrength = lazy<ComponentType<{ password: string }>>(async () => {
  try {
    const { PasswordStrength: Component } =
      await import('./components/PasswordStrength.js');
    return { default: Component };
  } catch {
    return { default: () => null };
  }
});

function PasswordInput(props: ComponentProps<typeof Input>) {
  const password = useInputState(String(props.defaultValue ?? ''));
  return (
    <>
      <Input {...password} {...props} defaultValue={undefined} />
      <Suspense fallback={<ProgressBar value={0} />}>
        <PasswordStrength password={password.value} />
      </Suspense>
    </>
  );
}

export function ChooseNewPassword() {
  const { token = requiredProp() } = useParams<'token'>();

  const form = useForm(async (formData) => {
    await fetch('/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({
        token,
        password: formData.get('password'),
      }),
    });

    window.location.href = '/auth?passwordChanged=true';
  });

  return (
    <>
      <Stack spacing="s">
        <h2 className="dmk-text-title2 dmk-text-600">Create a new password</h2>
        <p className="dmk-text-muted">
          From now on you'll sign in using this password
        </p>
      </Stack>
      <Stack as="form" action={form.action} className="dmk-margin-top-m">
        {form.state === 'error' && (
          <Alert intent="error" title="Invalid or expired link">
            This password reset link is invalid or has expired.
            <br />
            <Button as="a" href="/auth/forgot" size="s" variant="text">
              Request a new reset link
            </Button>
          </Alert>
        )}
        <input name="token" type="hidden" value={token} />
        <Input name="password" type="password" label="New password" required />
        <Button type="submit" disabled={form.isPending}>
          Update password
        </Button>
      </Stack>
      <div className="dmk-margin-top-xl">
        <Link to="../login/password">&larr; Back to login</Link>
      </div>
    </>
  );
}

export function VerifyEmailBanner() {
  const currentUser = useCurrentUser();
  const sendVerificationEmailMutation = useSendVerificationEmailMutation(
    currentUser?.email,
  );

  if (!currentUser || currentUser.isEmailVerified) {
    return null;
  }

  return (
    <Alert intent="warning" title="Verify your email">
      We have sent an email to <strong>{currentUser.email}</strong>. Please
      check your inbox.
      <br />
      <Button
        onClick={sendVerificationEmailMutation.mutate}
        variant="text"
        isPending={sendVerificationEmailMutation.isPending}
      >
        Resend email
      </Button>
    </Alert>
  );
}

type User = NonNullable<(typeof window)['store']['user']>;

const AuthContext = createContext<User | undefined>(undefined);
export function AuthProvider({
  currentUser,
  children,
}: {
  currentUser: User | undefined;
  children: ReactNode;
}) {
  return <AuthContext value={currentUser}>{children}</AuthContext>;
}

export function useCurrentUser() {
  return use(AuthContext);
}

export function SignedIn({ children }: { children: ReactNode }) {
  const currentUser = useCurrentUser();
  if (!currentUser) {
    return null;
  }
  return children;
}

/**
 * Redirect to `redirect` or render `null` if the user is already signed in.
 */
export function SignedOut({
  children,
  redirectSignedInTo = false,
}: {
  children: ReactNode;
  redirectSignedInTo?: string | false;
}) {
  const currentUser = useCurrentUser();
  if (currentUser) {
    if (redirectSignedInTo === false) {
      return null;
    }
    return <Navigate to={redirectSignedInTo} />;
  }
  return children;
}

export function VerifyMagicLink() {
  const { token = requiredProp() } = useParams<'token'>();

  const result = useQuery(
    async (signal) => {
      await fetch(`/auth/passwordless/login`, {
        method: 'POST',
        signal,
        body: JSON.stringify({
          type: 'token',
          token,
        }),
      });

      window.location.href = '/';
    },
    [token],
  );

  if (result.error) {
    throw result.error;
  }

  return null;
}

export function MagicLinkOtp() {
  const [searchParams] = useSearchParams();
  const challengeId =
    searchParams.get('challengeId') ??
    (() => {
      try {
        return window.sessionStorage.getItem('passwordless.challengeId') ?? '';
      } catch {
        return '';
      }
    })();

  const form = useForm(
    async (formData) => {
      await fetch('/auth/passwordless/login', {
        method: 'POST',
        body: JSON.stringify({
          type: 'otp',
          challengeId,
          otp: formData.get('otp'),
        }),
      });

      try {
        window.sessionStorage.removeItem('passwordless.challengeId');
      } catch {
        // ignore storage errors
      }

      window.location.href = '/';
    },
    { otp: '' },
  );

  if (!challengeId) {
    return (
      <Stack spacing="m">
        <Alert intent="warning" title="Request a new login code">
          Open the one-time password link from your email, or request a new
          passwordless login email.
        </Alert>
        <Button as={Link} to="../login/magic-link">
          Send a new code
        </Button>
      </Stack>
    );
  }

  return (
    <Stack as="form" action={form.action} spacing="m">
      <Stack spacing="s">
        <h2 className="dmk-text-title2 dmk-text-600">Enter your login code</h2>
        <p className="dmk-text-muted">
          Check your email for the magic link or one-time password.
        </p>
      </Stack>
      {form.state === 'error' && (
        <Alert intent="error" title="Invalid OTP">
          The one-time password is invalid or has expired.
        </Alert>
      )}
      <NumberInput
        name="otp"
        label="One-time password"
        required
        defaultValue={form.defaultValues?.otp}
        hint="Enter the one-time password from your email"
      />
      <Stack horizontal>
        <Button type="submit" disabled={form.isPending}>
          Login
        </Button>
        <Button as={Link} to="../login/magic-link" variant="outlined">
          Send a new code
        </Button>
      </Stack>
    </Stack>
  );
}
