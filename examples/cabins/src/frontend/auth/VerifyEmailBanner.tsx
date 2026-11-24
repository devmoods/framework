import { Alert, Button, useMutation, useToast } from '@devmoods/ui';

import { useCurrentUser } from './AuthContext.js';

import { fetch, getErrorMessage } from '../fetch.js';

export function VerifyEmailBanner() {
  const currentUser = useCurrentUser();
  const toast = useToast();
  const resend = useMutation(async () => {
    try {
      await fetch('/auth/verify-email-request', {
        method: 'POST',
        body: JSON.stringify({ email: currentUser?.email }),
      });
      toast({
        title: 'Email sent',
        description: 'Check your inbox.',
        intent: 'success',
      });
    } catch (error) {
      toast({
        title: 'Could not send the email',
        description: getErrorMessage(error),
        intent: 'error',
      });
    }
  });

  if (!currentUser || currentUser.isEmailVerified) {
    return null;
  }

  return (
    <Alert intent="warning" title="Verify your email">
      We have sent a link to <strong>{currentUser.email}</strong>.{' '}
      <Button
        variant="text"
        size="s"
        isPending={resend.isPending}
        onClick={resend.mutate}
      >
        Send again
      </Button>
    </Alert>
  );
}
