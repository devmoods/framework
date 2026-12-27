import {
  type FieldProps,
  type PrimitiveSchema,
  useSchemaWidget,
} from '@devmoods/forms';
import { Picker, type PickerOption } from '@devmoods/ui';

import { formatRecordLabel, getLabelColumns } from './labels.js';
import {
  searchForeignKeyRows,
  useDatabase,
  useForeignKeyRow,
} from './queries.js';
import { useTableConfig } from './state.js';

import { SUGGESTION_LIMIT, type UnknownTableRow } from '../types.js';

interface ForeignKeyWidgetProps extends FieldProps<PrimitiveSchema> {}

/** Shows the label of the chosen row, and searches in the other table. */
export function ForeignKeyWidget(props: ForeignKeyWidgetProps) {
  const { id, name, schema, xForm, value, error, disabled, onBlur, onChange } =
    useSchemaWidget(props);
  const foreignTable = xForm.widgetProps?.foreignTable as string;
  const foreignColumn = xForm.widgetProps?.foreignColumn as string;
  const nullable = xForm.widgetProps?.nullable === true;
  const currentKey = String(value ?? '');

  const { data: database } = useDatabase();
  const recordLabel = useTableConfig()[foreignTable]?.recordLabel ?? '';
  const labelColumns = getLabelColumns(
    recordLabel,
    database.tables[foreignTable],
  );
  const { data: currentRow } = useForeignKeyRow(
    foreignTable,
    foreignColumn,
    labelColumns,
    currentKey,
  );

  const toOption = (row: UnknownTableRow): PickerOption => {
    const key = String(row[foreignColumn]);
    const label = formatRecordLabel(recordLabel, row).trim() || key;
    return {
      value: key,
      label,
      description: label === key ? undefined : key,
    };
  };

  const search = async (text: string, signal: AbortSignal) => {
    const rows = await searchForeignKeyRows(
      foreignTable,
      foreignColumn,
      labelColumns,
      text,
      signal,
    );
    // An empty value means that nothing is chosen, so it would save NULL.
    const options = rows.map(toOption).filter((option) => option.value !== '');

    if (rows.length < SUGGESTION_LIMIT) {
      return options;
    }
    const group = `The first ${SUGGESTION_LIMIT} rows. Write more to find others.`;
    return options.map((option) => ({ ...option, group }));
  };

  const pick = (key: string | null) => {
    const isNumber = schema.type === 'number' || schema.type === 'integer';

    onChange({
      target: { name, value: key != null && isNumber ? Number(key) : key },
    });
    onBlur();
  };

  return (
    <div data-field-path={props.path}>
      <Picker
        id={id}
        label={schema.title}
        hint={schema.description}
        error={error}
        disabled={disabled}
        placeholder={nullable ? 'NULL' : 'Select…'}
        clearable={nullable}
        options={search}
        selectedOptions={currentRow ? [toOption(currentRow)] : []}
        value={currentKey === '' ? null : currentKey}
        onChange={pick}
      />
    </div>
  );
}
