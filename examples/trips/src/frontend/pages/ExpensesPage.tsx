import { useRows } from '@devmoods/sync-engine/react';
import {
  Alert,
  Button,
  Checkbox,
  CheckboxGroup,
  EmptyState,
  Input,
  isDeepEqual,
  ListGroup,
  ListGroupItem,
  Modal,
  Money,
  NumberInput,
  Select,
  Stack,
  Stat,
  useToast,
} from '@devmoods/ui';
import { memo, useState, type SubmitEvent } from 'react';
import { HiOutlinePencil } from 'react-icons/hi2';

import { toDay, formatDays } from '../../shared/days.js';
import { pickChanged } from '../../shared/pickChanged.js';
import { getBalances, settle } from '../../shared/settle.js';
import { useTripContext } from '../hooks.js';
import { useUser } from '../session.js';
import { sync, type ExpenseRow } from '../sync.js';

type ExpenseValues = Omit<ExpenseRow, 'id'>;

/** Those who have left can still have paid for something. */
function useGetName() {
  const { members } = useTripContext();
  const user = useUser()!;
  return (userId: string) =>
    userId === user.id
      ? 'You'
      : (members.find((member) => member.id === userId)?.name ??
        'Somebody who left');
}

const byDay = (a: ExpenseRow, b: ExpenseRow) =>
  b.spentOn.localeCompare(a.spentOn) || a.title.localeCompare(b.title);

export function ExpensesPage() {
  const { tripId, members } = useTripContext();
  const user = useUser()!;
  const getName = useGetName();
  const expenses = useRows(sync, tripId, 'expenses');
  const [editing, setEditing] = useState<ExpenseRow | ExpenseValues | null>(
    null,
  );

  const balances = getBalances(expenses);
  const balance = balances.get(user.id) ?? 0;
  const payments = settle(balances);
  const total = expenses.reduce((sum, expense) => sum + expense.amount, 0);

  const add = () =>
    setEditing({
      title: '',
      amount: 0,
      paidById: user.id,
      sharedBy: members.map((member) => member.id),
      spentOn: toDay(new Date()),
    });

  return (
    <Stack spacing="l">
      <div className="stats">
        <Stat label="The trip" value={<Money minorUnits value={total} />} />
        <Stat
          label={balance < 0 ? 'You owe' : 'You have coming'}
          value={<Money minorUnits value={Math.abs(balance)} />}
        />
      </div>
      <Button onClick={add}>Add an expense</Button>

      {payments.length > 0 && (
        <section aria-labelledby="settle">
          <h2 id="settle">To be even</h2>
          <ListGroup>
            {payments.map((payment) => (
              <ListGroupItem
                key={`${payment.from}-${payment.to}`}
                title={`${getName(payment.from)} → ${getName(payment.to)}`}
                end={<Money minorUnits value={payment.amount} />}
              />
            ))}
          </ListGroup>
        </section>
      )}

      {expenses.length === 0 ? (
        <EmptyState
          size="s"
          title="Nobody has paid for anything"
          description="Add what you pay for, and see who owes whom."
        />
      ) : (
        <section aria-labelledby="expenses">
          <h2 id="expenses">Expenses</h2>
          <ListGroup>
            {[...expenses].sort(byDay).map((expense) => (
              <ExpenseItem
                key={expense.id}
                expense={expense}
                payer={getName(expense.paidById)}
                onEdit={setEditing}
              />
            ))}
          </ListGroup>
        </section>
      )}

      {editing && (
        <ExpenseModal
          expense={editing}
          tripId={tripId}
          onDismiss={() => setEditing(null)}
        />
      )}
    </Stack>
  );
}

// IndexedDB gives us fresh objects. Compare the whole expense, since Edit
// needs the split even though the list does not show it.
const ExpenseItem = memo(function ExpenseItem({
  expense,
  payer,
  onEdit,
}: {
  expense: ExpenseRow;
  payer: string;
  onEdit: (expense: ExpenseRow) => void;
}) {
  return (
    <ListGroupItem
      title={expense.title}
      description={`${payer} paid, ${formatDays(expense.spentOn, null)}`}
      end={
        <span className="expense-end">
          <Money minorUnits value={expense.amount} />
          <Button
            variant="text"
            size="s"
            aria-label={`Edit ${expense.title}`}
            onClick={() => onEdit(expense)}
          >
            <HiOutlinePencil aria-hidden />
          </Button>
        </span>
      }
    />
  );
}, isDeepEqual);

function ExpenseModal({
  expense,
  tripId,
  onDismiss,
}: {
  expense: ExpenseRow | ExpenseValues;
  tripId: string;
  onDismiss: () => void;
}) {
  const { members } = useTripContext();
  const getName = useGetName();
  const toast = useToast();
  const [title, setTitle] = useState(expense.title);
  const [amount, setAmount] = useState(
    expense.amount === 0 ? '' : String(expense.amount / 100),
  );
  const [paidById, setPaidById] = useState(expense.paidById);
  const [sharedBy, setSharedBy] = useState(expense.sharedBy);
  const [spentOn, setSpentOn] = useState(expense.spentOn);
  const [error, setError] = useState<string | null>(null);

  // The ones who are here, and the ones who have left but are part of this
  const people = [
    ...new Set([
      ...members.map((member) => member.id),
      ...expense.sharedBy,
      expense.paidById,
    ]),
  ];

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values: ExpenseValues = {
      title: title.trim(),
      amount: Math.round(Number(amount) * 100),
      paidById,
      sharedBy,
      spentOn,
    };
    if (!(values.amount > 0)) {
      setError('How much was it?');
      return;
    }
    if (values.sharedBy.length === 0) {
      setError('Who is it for?');
      return;
    }
    if ('id' in expense) {
      void sync.update(
        tripId,
        'expenses',
        expense.id,
        pickChanged(expense, values),
      );
    } else {
      void sync.insert(tripId, 'expenses', values);
    }
    onDismiss();
  };

  const remove = () => {
    const { id, ...data } = expense as ExpenseRow;
    void sync.delete(tripId, 'expenses', id);
    onDismiss();
    toast({
      title: `${expense.title} is removed`,
      description: null,
      action: {
        label: 'Undo',
        onClick: () => void sync.insert(tripId, 'expenses', data),
      },
    });
  };

  return (
    <Modal
      isOpen
      title={expense.title || 'New expense'}
      onDismiss={onDismiss}
      sheet={[true, false, false]}
    >
      <Stack as="form" onSubmit={submit}>
        {error && <Alert intent="error" title={error} />}
        <Input
          label="What"
          required
          pattern=".*\S.*"
          maxLength={120}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <Stack horizontal>
          <NumberInput
            label="Amount"
            required
            min={0}
            max={1_000_000}
            endAdornment="kr"
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
          />
          <Input
            type="date"
            label="Day"
            required
            value={spentOn}
            onChange={(event) => setSpentOn(event.target.value)}
          />
        </Stack>
        <Select
          label="Who paid"
          value={paidById}
          onChange={(event) => setPaidById(event.target.value)}
        >
          {people.map((userId) => (
            <option key={userId} value={userId}>
              {getName(userId)}
            </option>
          ))}
        </Select>
        <fieldset className="plain-fieldset">
          <legend>Who is it for</legend>
          <CheckboxGroup
            name="sharedBy"
            value={sharedBy}
            onChange={setSharedBy}
          >
            {people.map((userId) => (
              <Checkbox key={userId} value={userId}>
                {getName(userId)}
              </Checkbox>
            ))}
          </CheckboxGroup>
        </fieldset>
        <Modal.Footer>
          {'id' in expense && (
            <Button variant="text" intent="danger" onClick={remove}>
              Remove
            </Button>
          )}
          <Button type="submit">Save</Button>
        </Modal.Footer>
      </Stack>
    </Modal>
  );
}
