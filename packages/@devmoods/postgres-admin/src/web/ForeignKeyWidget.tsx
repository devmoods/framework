import { Select } from '@devmoods/ui';
import { type FieldProps, type PrimitiveSchema } from '@devmoods/ui/forms';

import { formatRecordLabel } from './labels.js';
import { useForeignKeyOptions } from './queries.js';
import { useTableConfig } from './state.js';

import { type UnknownTableRow } from '../types.js';

interface ForeignKeyWidgetProps extends FieldProps<PrimitiveSchema> {}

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
  const nullable = widgetProps?.nullable === true;
  const stringValue = (props.value ?? '').toString();

  const { data: options = [] } = useForeignKeyOptions(
    foreignTable as string,
    foreignColumn as string,
  );
  const tableConfig = useTableConfig();
  const recordLabel =
    tableConfig[foreignTable as string]?.recordLabel ||
    `{{ ${foreignColumn as string} }}`;

  return (
    <Select
      label={props.schema.title}
      hint={props.schema.description}
      value={stringValue}
      onChange={(e) => {
        props.onChange({
          target: {
            name: props.name,
            value:
              e.target.value === '' && nullable
                ? null
                : props.schema.type === 'number' ||
                    props.schema.type === 'integer'
                  ? Number(e.target.value)
                  : e.target.value,
          },
        });
      }}
    >
      <option value="" disabled={!nullable}>
        {nullable ? 'NULL' : 'Select…'}
      </option>
      {options.map((o) => {
        const value = o[foreignColumn as string];
        return (
          <option key={String(value)} value={String(value)}>
            {formatRecordLabel(recordLabel, o) || guessLabel(o)}
          </option>
        );
      })}
    </Select>
  );
}
