import { Button, type ButtonIntent, useBoolean } from '@devmoods/ui';

import { useDatabase, useRowActionMutation } from './queries.js';

interface ConfirmButtonProps {
  children: string;
  intent?: ButtonIntent;
  disabled: boolean;
  onConfirm: () => void;
}

/**
 * Asks on the first click, and takes the second within 3 seconds. The text only
 * gets longer, so that the next button does not move in under the mouse.
 */
export function ConfirmButton({
  children,
  intent,
  disabled,
  onConfirm,
}: ConfirmButtonProps) {
  const confirm = useBoolean();

  const handleClick = () => {
    if (confirm.value) {
      confirm.disable();
      onConfirm();
    } else {
      confirm.enable();
      setTimeout(() => confirm.disable(), 3000);
    }
  };

  return (
    <Button
      size="s"
      variant="text"
      intent={intent}
      disabled={disabled}
      onClick={handleClick}
    >
      {confirm.value ? `${children}, sure?` : children}
    </Button>
  );
}

/** The buttons that the app adds to the rows of the table. */
export function RowActions({ tableId, pk }: { tableId: string; pk: string }) {
  const { data: database } = useDatabase();
  const mutation = useRowActionMutation(tableId, pk);

  return (database.rowActions[tableId] ?? []).map((name) => (
    <ConfirmButton
      key={name}
      disabled={mutation.isPending}
      onConfirm={() => mutation.mutate(name)}
    >
      {name}
    </ConfirmButton>
  ));
}
