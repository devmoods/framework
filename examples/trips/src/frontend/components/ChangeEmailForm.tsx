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

interface CodesFormProps {
  challengeId: string;
  currentEmail: string;
  newEmail: string;
  onClose: () => void;
}

function CodesForm({
  challengeId,
  currentEmail,
  newEmail,
  onClose,
}: CodesFormProps) {
  const isOnline = useIsOnline();
  const toast = useToast();
  const [currentEmailOtp, setCurrentEmailOtp] = useState('');
  const [newEmailOtp, setNewEmailOtp] = useState('');

  const change = useRequest(async () => {
    await changeEmail(challengeId, currentEmailOtp, newEmailOtp);
    toast({
      title: 'Email changed',
      description: 'Log in again on your other devices.',
      intent: 'success',
    });
    onClose();
  });

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void change.run();
  };

  return (
    <Stack as="form" onSubmit={submit}>
      {change.error && <Alert intent="error" title={change.error} />}
      <Input
        autoFocus
        label={`The code we sent to ${currentEmail}`}
        {...code}
        value={currentEmailOtp}
        onChange={(event) => setCurrentEmailOtp(event.target.value)}
      />
      <Input
        label={`The code we sent to ${newEmail}`}
        {...code}
        value={newEmailOtp}
        onChange={(event) => setNewEmailOtp(event.target.value)}
      />
      <Button type="submit" disabled={!isOnline} isPending={change.isPending}>
        Change email
      </Button>
      <Button variant="text" intent="neutral" onClick={onClose}>
        Start over
      </Button>
    </Stack>
  );
}

export function ChangeEmailForm({ currentEmail }: { currentEmail: string }) {
  const isOnline = useIsOnline();
  const [email, setEmail] = useState('');
  const [challengeId, setChallengeId] = useState<string | null>(null);

  const request = useRequest(async () => {
    setChallengeId(await requestEmailChange(email));
  });

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void request.run();
  };

  if (challengeId) {
    return (
      <CodesForm
        challengeId={challengeId}
        currentEmail={currentEmail}
        newEmail={email}
        onClose={() => {
          setChallengeId(null);
          setEmail('');
        }}
      />
    );
  }

  return (
    <Stack as="form" onSubmit={submit}>
      {request.error && <Alert intent="error" title={request.error} />}
      <Input
        type="email"
        label="New email"
        hint="We send a code to both the old and the new address"
        autoComplete="email"
        required
        value={email}
        onChange={(event) => setEmail(event.target.value)}
      />
      <Button type="submit" disabled={!isOnline} isPending={request.isPending}>
        Send codes
      </Button>
    </Stack>
  );
}
