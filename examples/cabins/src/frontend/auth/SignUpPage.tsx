import {
  Alert,
  Button,
  Divider,
  Input,
  ProgressBar,
  Stack,
} from '@devmoods/ui';
import { lazy, Suspense, useState, type ComponentType } from 'react';
import { Link } from 'react-router';

import { useAuthLink, useNext } from './AuthContext.js';

import { SignInWithGoogleButton } from '../components/SignInWithGoogleButton.js';
import { fetch } from '../fetch.js';
import { useForm } from '../useForm.js';

export function SignUpPage() {
  const next = useNext();
  const authLink = useAuthLink();
  const form = useForm(async ({ name, email, password }) => {
    await fetch('/users', {
      method: 'POST',
      body: JSON.stringify({ name, email, password }),
    });
    await fetch('/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    window.location.href = next;
  });

  return (
    <Stack spacing="m">
      <h1>Create an account</h1>
      <Stack as="form" action={form.action}>
        {form.state === 'error' && <Alert intent="error" title={form.error} />}
        <Input
          name="name"
          label="Name"
          autoComplete="name"
          minLength={2}
          required
          defaultValue={form.values.name}
        />
        <Input
          name="email"
          type="email"
          label="Email"
          autoComplete="email"
          required
          defaultValue={form.values.email}
        />
        <NewPasswordInput />
        <Button type="submit" isPending={form.isPending}>
          Create account
        </Button>
      </Stack>
      <Divider horizontal title="or" />
      <SignInWithGoogleButton />
      <p>
        Have an account? <Link to={authLink('/auth/login')}>Log in</Link>
      </p>
    </Stack>
  );
}

// The strength meter is big, so it is only loaded on this page.
const PasswordStrength = lazy<ComponentType<{ password: string }>>(async () => {
  try {
    const { PasswordStrength: Component } =
      await import('../components/PasswordStrength.js');
    return { default: Component };
  } catch {
    return { default: () => null };
  }
});

function NewPasswordInput() {
  const [password, setPassword] = useState('');
  return (
    <>
      <Input
        name="password"
        type="password"
        label="Password"
        hint="At least 8 characters"
        autoComplete="new-password"
        minLength={8}
        required
        value={password}
        onChange={(event) => setPassword(event.target.value)}
      />
      {/* Nothing is typed on the server, and it can not render lazy parts. */}
      {password && (
        <Suspense fallback={<ProgressBar value={0} aria-label="Strength" />}>
          <PasswordStrength password={password} />
        </Suspense>
      )}
    </>
  );
}
