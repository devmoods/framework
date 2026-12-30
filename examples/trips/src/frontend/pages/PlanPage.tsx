import { useRows } from '@devmoods/sync-engine/react';
import {
  Button,
  EmptyState,
  Input,
  isDeepEqual,
  ListGroup,
  ListGroupItem,
  Modal,
  Stack,
  useToast,
} from '@devmoods/ui';
import { memo, useState, type SubmitEvent } from 'react';
import { HiOutlinePencil, HiOutlinePlus } from 'react-icons/hi2';

import { formatDay, listDays, toDay } from '../../shared/days.js';
import { pickChanged } from '../../shared/pickChanged.js';
import { useTripContext } from '../hooks.js';
import { sync, type PlanRow } from '../sync.js';

type PlanValues = Omit<PlanRow, 'id'>;

/** What has a time comes in that order, and the rest after it. */
const byTime = (a: PlanRow, b: PlanRow) =>
  (a.time ?? '99').localeCompare(b.time ?? '99') ||
  a.title.localeCompare(b.title);

function newPlan(day: string): PlanValues {
  return { day, time: null, title: '', note: '' };
}

export function PlanPage() {
  const { tripId, row } = useTripContext();
  const plans = useRows(sync, tripId, 'plans');
  const [editing, setEditing] = useState<PlanRow | PlanValues | null>(null);

  const tripDays = row.startsOn
    ? listDays(row.startsOn, row.endsOn ?? row.startsOn)
    : [];
  const byDay = Map.groupBy(plans, (plan) => plan.day);
  // Also the days outside of the trip, e.g. when the dates are moved
  const days = [...new Set([...tripDays, ...byDay.keys()])].sort();

  return (
    <Stack spacing="l">
      {days.length === 0 && (
        <EmptyState
          title="No days yet"
          description="Set the dates of the trip under People, or add something to a day here."
          actions={
            <Button onClick={() => setEditing(newPlan(toDay(new Date())))}>
              Add
            </Button>
          }
        />
      )}
      {days.map((day) => (
        <PlanDay
          key={day}
          day={day}
          plans={byDay.get(day) ?? []}
          onEdit={setEditing}
        />
      ))}
      {editing && (
        <PlanModal
          plan={editing}
          tripId={tripId}
          onDismiss={() => setEditing(null)}
        />
      )}
    </Stack>
  );
}

// IndexedDB returns new objects, even for days that have not changed.
const PlanDay = memo(function PlanDay({
  day,
  plans,
  onEdit,
}: {
  day: string;
  plans: PlanRow[];
  onEdit: (plan: PlanValues | PlanRow) => void;
}) {
  const label = formatDay(day);

  return (
    <section aria-label={label}>
      <div className="section-row">
        <h2>{label}</h2>
        <Button
          variant="text"
          size="s"
          aria-label={`Add to ${label}`}
          onClick={() => onEdit(newPlan(day))}
        >
          <HiOutlinePlus aria-hidden />
        </Button>
      </div>
      {plans.length === 0 ? (
        <p className="dmk-text-muted">Nothing planned</p>
      ) : (
        <ListGroup>
          {plans.toSorted(byTime).map((plan) => (
            <ListGroupItem
              key={plan.id}
              start={<span className="time">{plan.time ?? ''}</span>}
              title={plan.title}
              description={plan.note || undefined}
              end={
                <Button
                  variant="text"
                  size="s"
                  aria-label={`Edit ${plan.title}`}
                  onClick={() => onEdit(plan)}
                >
                  <HiOutlinePencil aria-hidden />
                </Button>
              }
            />
          ))}
        </ListGroup>
      )}
    </section>
  );
}, isDeepEqual);

function PlanModal({
  plan,
  tripId,
  onDismiss,
}: {
  plan: PlanRow | PlanValues;
  tripId: string;
  onDismiss: () => void;
}) {
  const toast = useToast();
  const [day, setDay] = useState(plan.day);
  const [time, setTime] = useState(plan.time ?? '');
  const [title, setTitle] = useState(plan.title);
  const [note, setNote] = useState(plan.note);

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    const values: PlanValues = {
      day,
      time: time || null,
      title: title.trim(),
      note: note.trim(),
    };
    if ('id' in plan) {
      void sync.update(tripId, 'plans', plan.id, pickChanged(plan, values));
    } else {
      void sync.insert(tripId, 'plans', values);
    }
    onDismiss();
  };

  const remove = () => {
    const { id, ...data } = plan as PlanRow;
    void sync.delete(tripId, 'plans', id);
    onDismiss();
    toast({
      title: `${plan.title} is removed`,
      description: null,
      action: {
        label: 'Undo',
        onClick: () => void sync.insert(tripId, 'plans', data),
      },
    });
  };

  return (
    <Modal
      isOpen
      title={plan.title || 'Add to the plan'}
      onDismiss={onDismiss}
      sheet={[true, false, false]}
    >
      <Stack as="form" onSubmit={submit}>
        <Input
          label="What"
          required
          pattern=".*\S.*"
          maxLength={120}
          value={title}
          onChange={(event) => setTitle(event.target.value)}
        />
        <Stack horizontal>
          <Input
            type="date"
            label="Day"
            required
            value={day}
            onChange={(event) => setDay(event.target.value)}
          />
          <Input
            type="time"
            label="Time"
            value={time}
            onChange={(event) => setTime(event.target.value)}
          />
        </Stack>
        <Input
          multiline
          rows={4}
          label="Note"
          maxLength={2000}
          value={note}
          onChange={(event) => setNote(event.target.value)}
        />
        <Modal.Footer>
          {'id' in plan && (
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
