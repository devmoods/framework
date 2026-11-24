import { Button, Input, Modal, Select, Stack } from '@devmoods/ui';
import { useState, type SubmitEvent } from 'react';

import { type TripRow } from '../sync.js';
import { templates } from '../templates.js';

export type TripValues = Omit<TripRow, 'id'>;

const empty: TripValues = {
  name: '',
  destination: '',
  startsOn: null,
  endsOn: null,
};

export function TripFormModal({
  title,
  trip = empty,
  withTemplate = false,
  onDismiss,
  onSubmit,
}: {
  title: string;
  trip?: TripValues;
  withTemplate?: boolean;
  onDismiss: () => void;
  onSubmit: (values: TripValues, templateId: string) => void;
}) {
  const [name, setName] = useState(trip.name);
  const [destination, setDestination] = useState(trip.destination);
  const [startsOn, setStartsOn] = useState(trip.startsOn ?? '');
  const [endsOn, setEndsOn] = useState(trip.endsOn ?? '');
  const [templateId, setTemplateId] = useState(templates[0]!.id);

  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    onSubmit(
      {
        name: name.trim(),
        destination: destination.trim(),
        startsOn: startsOn || null,
        endsOn: endsOn || null,
      },
      templateId,
    );
  };

  return (
    <Modal
      isOpen
      title={title}
      onDismiss={onDismiss}
      sheet={[true, false, false]}
    >
      <Stack as="form" onSubmit={submit}>
        <Input
          label="Name"
          required
          pattern=".*\S.*"
          maxLength={80}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <Input
          label="Where"
          maxLength={120}
          value={destination}
          onChange={(event) => setDestination(event.target.value)}
        />
        <Stack horizontal>
          <Input
            type="date"
            label="From"
            value={startsOn}
            onChange={(event) => setStartsOn(event.target.value)}
          />
          <Input
            type="date"
            label="To"
            min={startsOn}
            value={endsOn}
            onChange={(event) => setEndsOn(event.target.value)}
          />
        </Stack>
        {withTemplate && (
          <Select
            label="Packing list"
            value={templateId}
            onChange={(event) => setTemplateId(event.target.value)}
          >
            {templates.map((template) => (
              <option key={template.id} value={template.id}>
                {template.label}
              </option>
            ))}
          </Select>
        )}
        <Button type="submit">Save</Button>
      </Stack>
    </Modal>
  );
}
