import { Button, Input, Stack } from '@devmoods/ui';

import { useForm } from './useForm.js';

export function Auth() {
  return (
    <>
      <LoginForm />
    </>
  );
}

export function LoginForm() {
  const form = useForm(() => {});
  return (
    <Stack as="form" action={form.action}>
      <Input name="email" type="text" label="Email" />
      <Input name="password" type="password" label="Password" />
      <Button type="submit" disabled={form.isPending}>
        Login
      </Button>
    </Stack>
  );
}
