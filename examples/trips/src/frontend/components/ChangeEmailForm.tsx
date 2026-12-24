import { Alert, Button, Input, Stack, useToast } from '@devmoods/ui';
import { useState, type SubmitEvent } from 'react';

import { changeEmail, requestEmailChange } from '../account.js';
import { useIsOnline, useRequest } from '../hooks.js';

const code = {
  inputMode: 'numeric',
  autoComplete: 'one-time-code',
  pattern: '[0-9]{6}',
  required: true,
} as const;

export function ChangeEmailForm({ currentEmail }: { currentEmail: string }) {
  const isOnline = useIsOnline();
  const toast = useToast();
  const [email, setEmail] = useState('');
  const [currentEmailOtp, setCurrentEmailOtp] = useState('');
  const [newEmailOtp, setNewEmailOtp] = useState('');
  const [challengeId, setChallengeId] = useState<string | null>(null);

  const startOver = () => {
    setChallengeId(null);
    setCurrentEmailOtp('');
    setNewEmailOtp('');
  };

  const request = useRequest(async () => {
    setChallengeId(await requestEmailChange(email));
  });
  const change = useRequest(async () => {
    await changeEmail(challengeId!, currentEmailOtp, newEmailOtp);
    startOver();
    setEmail('');
    toast({
      title: 'Email changed',
      description: 'Log in again on your other devices.',
      intent: 'success',
    });
  });

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void (challengeId ? change.run() : request.run());
  };

  return (
    <Stack as="form" onSubmit={submit}>
      {challengeId ? (
        <>
          {change.error && <Alert intent="error" title={change.error} />}
          <Input
            key="current"
            autoFocus
            label={`The code we sent to ${currentEmail}`}
            {...code}
            value={currentEmailOtp}
            onChange={(event) => setCurrentEmailOtp(event.target.value)}
          />
          <Input
            key="new"
            label={`The code we sent to ${email}`}
            {...code}
            value={newEmailOtp}
            onChange={(event) => setNewEmailOtp(event.target.value)}
          />
          <Button
            type="submit"
            disabled={!isOnline}
            isPending={change.isPending}
          >
            Change email
          </Button>
          <Button variant="text" intent="neutral" onClick={startOver}>
            Start over
          </Button>
        </>
      ) : (
        <>
          {request.error && <Alert intent="error" title={request.error} />}
          <Input
            key="email"
            type="email"
            label="New email"
            hint="We send a code to both the old and the new address"
            autoComplete="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
          <Button
            type="submit"
            disabled={!isOnline}
            isPending={request.isPending}
          >
            Send codes
          </Button>
        </>
      )}
    </Stack>
  );
}
