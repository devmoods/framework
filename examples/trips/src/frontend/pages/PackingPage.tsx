import { useRows } from '@devmoods/sync-engine/react';
import {
  Button,
  Checkbox,
  Combobox,
  Counter,
  EmptyState,
  Input,
  LinkOverlay,
  ListGroup,
  ListGroupItem,
  Modal,
  ProgressBar,
  Radio,
  RadioGroup,
  Select,
  Stack,
  useToast,
} from '@devmoods/ui';
import { useState, type SubmitEvent } from 'react';
import { HiOutlinePencil, HiOutlinePlus } from 'react-icons/hi2';

import { useTripContext } from '../hooks.js';
import { useUser } from '../session.js';
import { sync, type ItemRow } from '../sync.js';

const DEFAULT_CATEGORY = 'Other';

type Filter = 'all' | 'mine' | 'left';

const matches = (item: ItemRow, filter: Filter, userId: string) =>
  filter === 'all' ||
  (filter === 'mine' ? item.assigneeId === userId : !item.packed);

function groupByCategory(items: ItemRow[]) {
  const groups = Map.groupBy(items, (item) => item.category);
  return [...groups]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([category, group]) => ({
      category,
      items: group.sort(
        (a, b) =>
          Number(a.packed) - Number(b.packed) || a.name.localeCompare(b.name),
      ),
    }));
}

export function PackingPage() {
  const { tripId } = useTripContext();
  const user = useUser()!;
  const items = useRows(sync, tripId, 'items');
  const [filter, setFilter] = useState<Filter>('all');
  const [editingId, setEditingId] = useState<string | null>(null);

  const packed = items.filter((item) => item.packed).length;
  const visible = items.filter((item) => matches(item, filter, user.id));
  // Read again on every render, so it shows what others change meanwhile
  const editing = items.find((item) => item.id === editingId);

  return (
    <Stack spacing="l">
      {items.length > 0 && (
        <Stack spacing="s">
          <strong id="progress">
            {packed} of {items.length} packed
          </strong>
          <ProgressBar
            value={packed / items.length}
            aria-labelledby="progress"
          />
        </Stack>
      )}

      <AddItemForm tripId={tripId} items={items} />

      {items.length > 0 && (
        <RadioGroup
          name="filter"
          variant="toggleGroup"
          as={Stack}
          horizontal
          value={filter}
          onChange={(event) => setFilter(event.target.value as Filter)}
        >
          <Radio value="all">All</Radio>
          <Radio value="mine">I bring</Radio>
          <Radio value="left">Not packed</Radio>
        </RadioGroup>
      )}

      {visible.length === 0 && (
        <EmptyState
          size="s"
          title={items.length === 0 ? 'The sack is empty' : 'Nothing here'}
          description={
            items.length === 0
              ? 'Write down what to bring, and who brings it.'
              : 'Pick another filter to see the rest.'
          }
        />
      )}

      {groupByCategory(visible).map(({ category, items: group }) => (
        <section key={category} aria-label={category}>
          <h2>{category}</h2>
          <ListGroup>
            {group.map((item) => (
              <Item
                key={item.id}
                item={item}
                tripId={tripId}
                onEdit={setEditingId}
              />
            ))}
          </ListGroup>
        </section>
      ))}

      {editing && (
        <ItemModal
          key={editing.id}
          item={editing}
          tripId={tripId}
          categories={[...new Set(items.map((item) => item.category))]}
          onDismiss={() => setEditingId(null)}
        />
      )}
    </Stack>
  );
}

function AddItemForm({ tripId, items }: { tripId: string; items: ItemRow[] }) {
  const [name, setName] = useState('');
  const [category, setCategory] = useState('');

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void sync.insert(tripId, 'items', {
      name: name.trim(),
      category: category.trim() || DEFAULT_CATEGORY,
      quantity: 1,
      assigneeId: null,
      packed: false,
    });
    // The category stays: the next thing is often of the same kind
    setName('');
  };

  return (
    <form className="add-item" onSubmit={submit}>
      <Input
        label="Bring"
        required
        pattern=".*\S.*"
        maxLength={120}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <Combobox
        label="Kind"
        suggestions={[...new Set(items.map((item) => item.category))]}
        value={category}
        onChange={setCategory}
      />
      <Button type="submit" aria-label="Add">
        <HiOutlinePlus aria-hidden />
      </Button>
    </form>
  );
}

function Item({
  item,
  tripId,
  onEdit,
}: {
  item: ItemRow;
  tripId: string;
  onEdit: (id: string) => void;
}) {
  const { members } = useTripContext();
  const user = useUser()!;
  const checkboxId = `packed-${item.id}`;
  const assignee = members.find((member) => member.id === item.assigneeId);

  return (
    <ListGroupItem
      className="item"
      data-packed={item.packed}
      start={
        <Checkbox
          id={checkboxId}
          checked={item.packed}
          onChange={(event) =>
            void sync.update(tripId, 'items', item.id, {
              packed: event.target.checked,
            })
          }
        />
      }
      title={
        <LinkOverlay as="label" htmlFor={checkboxId}>
          {item.name}
          {item.quantity > 1 && (
            <span className="dmk-text-muted"> × {item.quantity}</span>
          )}
        </LinkOverlay>
      }
      description={
        assignee && (assignee.id === user.id ? 'You' : assignee.name)
      }
      end={
        <Button
          variant="text"
          size="s"
          aria-label={`Edit ${item.name}`}
          onClick={() => onEdit(item.id)}
        >
          <HiOutlinePencil aria-hidden />
        </Button>
      }
    />
  );
}

function ItemModal({
  item,
  tripId,
  categories,
  onDismiss,
}: {
  item: ItemRow;
  tripId: string;
  categories: string[];
  onDismiss: () => void;
}) {
  const { members } = useTripContext();
  const toast = useToast();
  const [name, setName] = useState(item.name);
  const [category, setCategory] = useState(item.category);

  // Only the field that changes is sent, so two people can edit one thing
  const update = (patch: Partial<Omit<ItemRow, 'id'>>) =>
    void sync.update(tripId, 'items', item.id, patch);

  const remove = () => {
    const { id, ...data } = item;
    void sync.delete(tripId, 'items', id);
    onDismiss();
    toast({
      title: `${item.name} is off the list`,
      description: null,
      action: {
        label: 'Undo',
        // As a new row: a deleted ID is never used again
        onClick: () => void sync.insert(tripId, 'items', data),
      },
    });
  };

  return (
    <Modal
      isOpen
      title={item.name}
      onDismiss={onDismiss}
      sheet={[true, false, false]}
    >
      <Stack>
        <Input
          label="Name"
          maxLength={120}
          value={name}
          onChange={(event) => setName(event.target.value)}
          onBlur={() => name.trim() && update({ name: name.trim() })}
        />
        <Combobox
          label="Kind"
          suggestions={categories}
          value={category}
          onChange={(value) => {
            setCategory(value);
            if (value.trim()) {
              update({ category: value.trim().slice(0, 40) });
            }
          }}
        />
        <Select
          label="Who brings it"
          value={item.assigneeId ?? ''}
          onChange={(event) =>
            update({ assigneeId: event.target.value || null })
          }
        >
          <option value="">Not decided</option>
          {members.map((member) => (
            <option key={member.id} value={member.id}>
              {member.name}
            </option>
          ))}
        </Select>
        <Stack horizontal alignItems="center" justifyContent="space-between">
          <label htmlFor="quantity">How many</label>
          <Counter
            id="quantity"
            min={1}
            max={99}
            value={item.quantity}
            onChange={(event) =>
              update({ quantity: Number(event.target.value) || 1 })
            }
          />
        </Stack>
        <Modal.Footer>
          <Button variant="text" intent="danger" onClick={remove}>
            Remove
          </Button>
          <Button onClick={onDismiss}>Done</Button>
        </Modal.Footer>
      </Stack>
    </Modal>
  );
}
