import {
  type FieldProps,
  type PrimitiveSchema,
  useSchemaWidget,
} from '@devmoods/forms';
import {
  CommandPalette,
  type CommandPaletteItem,
  HelperText,
  Label,
  TextErrorMessage,
  useDebounce,
} from '@devmoods/ui';
import { useState } from 'react';
import { HiChevronUpDown } from 'react-icons/hi2';

import { formatRecordLabel, getLabelColumns } from './labels.js';
import { useDatabase, useForeignKeyOptions } from './queries.js';
import { useTableConfig } from './state.js';

import { SUGGESTION_LIMIT, type UnknownTableRow } from '../types.js';

interface ForeignKeyWidgetProps extends FieldProps<PrimitiveSchema> {}

/** A button with the chosen row. It opens a search in the other table. */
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

  const [isOpen, setIsOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [pickedRow, setPickedRow] = useState<UnknownTableRow | null>(null);

  const getKey = (row: UnknownTableRow) => String(row[foreignColumn]);

  const getLabel = (row: UnknownTableRow) =>
    formatRecordLabel(recordLabel, row).trim() || getKey(row);

  const isPicked = pickedRow != null && getKey(pickedRow) === currentKey;
  const { data: currentRows = [] } = useForeignKeyOptions(
    foreignTable,
    foreignColumn,
    labelColumns,
    { value: currentKey },
    { enabled: currentKey !== '' && !isPicked },
  );
  const currentRow = isPicked ? pickedRow : currentRows.at(0);

  const trimmedSearch = search.trim();
  const debouncedSearch = useDebounce(trimmedSearch, 200);
  const options = useForeignKeyOptions(
    foreignTable,
    foreignColumn,
    labelColumns,
    { search: debouncedSearch },
    { enabled: isOpen },
  );
  const isLoading = options.isFetching || debouncedSearch !== trimmedSearch;
  const rows = (!isLoading && options.data) || [];

  const pick = (row: UnknownTableRow | null) => {
    const key = row && getKey(row);
    const isNumber = schema.type === 'number' || schema.type === 'integer';

    setPickedRow(row);
    onChange({
      target: { name, value: key != null && isNumber ? Number(key) : key },
    });
    onBlur();
  };

  const items = rows.map((row): CommandPaletteItem => {
    const key = getKey(row);
    const label = getLabel(row);
    return {
      id: `row:${key}`,
      label,
      description: label === key ? undefined : key,
      onSelect: () => pick(row),
    };
  });

  return (
    <div data-field-path={props.path}>
      <Label id={`${id}_label`} htmlFor={id}>
        {schema.title}
      </Label>
      {schema.description && (
        <HelperText id={`${id}_hint`}>{schema.description}</HelperText>
      )}
      <button
        id={id}
        type="button"
        className="foreign-key-field"
        aria-haspopup="dialog"
        aria-labelledby={`${id}_label ${id}`}
        data-error={!!error || undefined}
        data-placeholder={currentKey === '' || undefined}
        aria-describedby={
          [schema.description && `${id}_hint`, error && `${id}_error`]
            .filter(Boolean)
            .join(' ') || undefined
        }
        disabled={disabled}
        onClick={() => {
          setSearch('');
          setIsOpen(true);
        }}
      >
        <span>
          {currentKey === ''
            ? nullable
              ? 'NULL'
              : 'Select…'
            : currentRow
              ? getLabel(currentRow)
              : currentKey}
        </span>
        <HiChevronUpDown aria-hidden />
      </button>
      {error && (
        <TextErrorMessage id={`${id}_error`} role="alert">
          {error}
        </TextErrorMessage>
      )}
      <CommandPalette
        aria-label={`Pick a row for ${schema.title ?? name}`}
        isOpen={isOpen}
        onDismiss={() => setIsOpen(false)}
        search={search}
        onSearchChange={setSearch}
        filter={false}
        loading={isLoading}
        placeholder={`Search in ${[...new Set([...labelColumns, foreignColumn])].join(', ')}`}
        emptyText={
          options.isError ? 'The search failed. Try again.' : undefined
        }
        items={[
          ...(nullable && trimmedSearch === ''
            ? [{ id: 'null', label: 'NULL', onSelect: () => pick(null) }]
            : []),
          ...(rows.length === SUGGESTION_LIMIT
            ? [
                {
                  label: `The first ${SUGGESTION_LIMIT} rows. Write more to find others.`,
                  items,
                },
              ]
            : items),
        ]}
      />
    </div>
  );
}
