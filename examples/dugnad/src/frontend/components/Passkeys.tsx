import {
  Alert,
  Button,
  LoadError,
  Panel,
  Stack,
  Text,
  useConfirm,
  useFormat,
  useMutation,
  useQuery,
  useToast,
} from '@devmoods/ui';

import { type PasskeyItem } from '../../api/passkeysRouter.js';
import { api, getErrorMessage } from '../api.js';
import {
  addPasskey,
  getPasskeyErrorMessage,
  supportsPasskeys,
} from '../passkeys.js';

/** The passkeys of the user: plain REST, like the login. */
export function usePasskeys() {
  return useQuery(
    (signal) => api<PasskeyItem[]>('GET', '/passkeys', undefined, signal),
    [],
  );
}

export function Passkeys({
  passkeys,
}: {
  passkeys: ReturnType<typeof usePasskeys>;
}) {
  const toast = useToast();
  const confirm = useConfirm();
  const { formatDate } = useFormat();
  const add = useMutation(async () => {
    await addPasskey();
    passkeys.refetch();
    toast({ title: 'Passkey added' });
  });

  const remove = async (id: string) => {
    const confirmed = await confirm({
      intent: 'danger',
      title: 'Delete the passkey?',
      description:
        'It can not be used to log in here any more. All your other devices are logged out.',
      confirmLabel: 'Delete',
    });
    if (!confirmed) {
      return;
    }
    try {
      await api('DELETE', `/passkeys/${id}`);
    } catch (error) {
      toast({
        intent: 'error',
        title: 'Could not delete the passkey',
        description: getErrorMessage(error),
      });
    }
    // Also when it failed: it can be deleted in another tab
    passkeys.refetch();
  };

  const day = (date: string) => formatDate(date, { dateStyle: 'medium' });

  return (
    <Panel title="Passkeys">
      <Stack spacing="m">
        <Text muted>
          Log in with your face, your fingerprint or a PIN, without a code by
          email.
        </Text>
        {passkeys.lastError && (
          <LoadError
            size="s"
            titleAs="h2"
            title="Could not load the passkeys"
            description={getErrorMessage(passkeys.lastError)}
            onRetry={passkeys.refetch}
            isPending={passkeys.loading}
          />
        )}
        {passkeys.data?.map(({ id, createdAt, lastUsedAt }) => (
          <Stack
            key={id}
            horizontal
            spacing="s"
            alignItems="center"
            justifyContent="space-between"
          >
            <Text>
              Added {day(createdAt)},{' '}
              {lastUsedAt ? `last used ${day(lastUsedAt)}` : 'not used yet'}
            </Text>
            <Button
              variant="text"
              intent="danger"
              onClick={() => void remove(id)}
            >
              Delete
            </Button>
          </Stack>
        ))}
        {add.error != null && (
          <Alert intent="error" title={getPasskeyErrorMessage(add.error)} />
        )}
        {supportsPasskeys() ? (
          <Button
            variant="outlined"
            isPending={add.isPending}
            onClick={() => void add.mutate(undefined).catch(() => {})}
          >
            Add a passkey
          </Button>
        ) : (
          <Text muted>This browser can not add passkeys.</Text>
        )}
      </Stack>
    </Panel>
  );
}
