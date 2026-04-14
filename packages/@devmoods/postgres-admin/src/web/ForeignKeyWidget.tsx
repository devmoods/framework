import { Select } from '@devmoods/ui';
import { type FieldProps, type NumberSchema } from '@devmoods/ui/forms';

import { useForeignKeyOptions } from './queries.js';

import { type UnknownTableRow } from '../types.js';

interface ForeignKeyWidgetProps extends FieldProps<NumberSchema> {}

const guessLabel = (o: UnknownTableRow) => {
  if (o.name) {
    return String(o.name);
  }
  if (o.title) {
    return String(o.title);
  }
  if (o.slug) {
    return String(o.slug);
  }
  return JSON.stringify(o);
};

export function ForeignKeyWidget(props: ForeignKeyWidgetProps) {
  const widgetProps = props.schema.$bitiforms?.widgetProps;
  const { foreignTable, foreignColumn } = widgetProps || {};

  const { data: options = [] } = useForeignKeyOptions(
    foreignTable as string,
    foreignColumn as string,
  );

  const stringValue = (props.value || '').toString();

  return (
    <Select
      label={props.schema.title}
      hint={props.schema.description}
      value={stringValue}
      onChange={(e) => {
        props.onChange({
          target: {
            name: props.name,
            value: Number(e.target.value),
          },
        });
      }}
    >
      {options.map((o) => (
        <option key={String(o.id)} value={String(o.id)}>
          {String(o.id)}: {guessLabel(o)}
        </option>
      ))}
    </Select>
  );
}
