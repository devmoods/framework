import {
  Alert,
  Button,
  Dialog,
  Input,
  Stack,
  useModal,
  useToast,
} from '@devmoods/ui';
import { useState, type SubmitEvent } from 'react';
import { Link, useNavigate } from 'react-router';

import { changeName, logOut } from '../account.js';
import { ChangeEmailForm } from '../components/ChangeEmailForm.js';
import { Devices } from '../components/Devices.js';
import { useIsOnline, useRequest } from '../hooks.js';
import { useUser } from '../session.js';
import { countUnsent } from '../trips.js';

export function ProfilePage() {
  const user = useUser()!;
  const isOnline = useIsOnline();
  const toast = useToast();
  const navigate = useNavigate();
  const confirm = useModal();
  const [name, setName] = useState(user.name);

  const save = useRequest(async () => {
    await changeName(name);
    toast({
      title: 'Saved',
      description: 'The others see it the next time they are online.',
      intent: 'success',
    });
  });
  const leave = useRequest(async () => {
    await logOut();
    // Not back here after the next login
    await navigate('/login', { replace: true });
  });

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void save.run();
  };

  return (
    <main className="page">
      <Stack spacing="l">
        <Link to="/">My trips</Link>
        <h1>You</h1>
        <Stack as="form" onSubmit={submit}>
          {save.error && <Alert intent="error" title={save.error} />}
          <Input
            label="Name"
            hint="What the others on the trip see"
            required
            maxLength={60}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          <Button type="submit" disabled={!isOnline} isPending={save.isPending}>
            Save
          </Button>
        </Stack>
        <ChangeEmailForm currentEmail={user.email} />
        {/* A new email ends all sessions, so load the list again */}
        <Devices key={user.email} />
        <Stack spacing="s">
          <p className="dmk-text-muted">Logged in as {user.email}</p>
          {leave.error && <Alert intent="error" title={leave.error} />}
          <Button
            variant="outlined"
            disabled={!isOnline}
            isPending={leave.isPending}
            onClick={() => {
              void countUnsent().then((unsent) => {
                if (unsent > 0) {
                  confirm.open();
                } else {
                  void leave.run();
                }
              });
            }}
          >
            Log out
          </Button>
          {!isOnline && (
            <p className="dmk-text-muted">You need to be online for this.</p>
          )}
        </Stack>
      </Stack>
      <Dialog
        isOpen={confirm.isOpen}
        intent="danger"
        title="Log out and lose changes?"
        description="Some changes are not sent yet. They are deleted from this device if you log out now."
        confirmLabel="Log out"
        onCancel={confirm.dismiss}
        onConfirm={async () => {
          await leave.run();
          confirm.dismiss();
        }}
      />
    </main>
  );
}
