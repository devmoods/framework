import {
  type FieldProps,
  type StringSchema,
  useSchemaWidget,
} from '@devmoods/forms';
import { widgets } from '@devmoods/forms-ui';
import {
  DatePicker,
  HelperText,
  Input,
  Label,
  Select,
  Stack,
  TextErrorMessage,
  TimePicker,
} from '@devmoods/ui';
import { format } from 'date-fns';

import {
  type ClockTime,
  isPlainDate,
  parseTimestamp,
  updateTimestamp,
} from './dateTime.js';

type ColumnWidgetProps = FieldProps<StringSchema, string | null>;

/** Dates the picker can not show, like 'infinity', are edited as text. */
export function DateColumnWidget(props: ColumnWidgetProps) {
  return props.value && !isPlainDate(props.value) ? (
    <widgets.TextInputWidget {...props} value={props.value ?? ''} />
  ) : (
    <widgets.DateWidget {...props} />
  );
}

export function DateTimeWidget(props: ColumnWidgetProps) {
  const { id, name, schema, xForm, value, error, disabled, onBlur, onChange } =
    useSchemaWidget(props);
  const hasTimeZone = xForm.widgetProps?.hasTimeZone === true;
  const current = value ? parseTimestamp(value, hasTimeZone) : null;

  if (value && !current) {
    return <widgets.TextInputWidget {...props} value={props.value ?? ''} />;
  }

  const handleChange = (next: ClockTime | null) => {
    onChange({
      target: { name, value: updateTimestamp(value, next, hasTimeZone) },
    });
    onBlur();
  };

  const timeZone = hasTimeZone
    ? Intl.DateTimeFormat().resolvedOptions().timeZone
    : 'No time zone';
  const hint = [schema.description, timeZone].filter(Boolean).join(' · ');

  return (
    <div data-field-path={props.path}>
      {schema.title && <Label htmlFor={id}>{schema.title}</Label>}
      <HelperText id={`${id}_hint`}>{hint}</HelperText>
      <Stack horizontal spacing="xs">
        <DatePicker
          id={id}
          name={name}
          placeholder="yyyy-mm-dd"
          aria-label={`${schema.title ?? name} date`}
          aria-describedby={error ? `${id}_hint ${id}_error` : `${id}_hint`}
          aria-invalid={!!error}
          disabled={disabled}
          value={current && new Date(`${current.date}T00:00:00`)}
          onChange={(date) =>
            handleChange(
              date && {
                date: format(date, 'yyyy-MM-dd'),
                time: current?.time ?? '00:00:00',
              },
            )
          }
        />
        <TimePicker
          id={`${id}_time`}
          name={`${name}_time`}
          placeholder="hh:mm:ss"
          aria-label={`${schema.title ?? name} time`}
          showSeconds
          disabled={disabled || !current}
          value={current?.time ?? null}
          onChange={(time) =>
            handleChange(
              current && { date: current.date, time: time ?? '00:00:00' },
            )
          }
        />
      </Stack>
      {error && (
        <TextErrorMessage id={`${id}_error`} role="alert">
          {error}
        </TextErrorMessage>
      )}
    </div>
  );
}

/** Grows with the text to half the screen. */
function MultilineWidget({
  isCode = false,
  ...props
}: ColumnWidgetProps & { isCode?: boolean }) {
  const { id, name, schema, value, error, disabled, onBlur, onChange } =
    useSchemaWidget(props);

  return (
    <Input
      data-field-path={props.path}
      id={id}
      name={name}
      label={schema.title}
      hint={schema.description}
      error={error}
      disabled={disabled}
      value={value ?? ''}
      onBlur={onBlur}
      onChange={onChange}
      multiline
      autoGrow
      rows={isCode ? 2 : 1}
      spellCheck={!isCode}
      inputClassName={isCode ? 'json-input' : undefined}
    />
  );
}

export function LongTextWidget(props: ColumnWidgetProps) {
  return <MultilineWidget {...props} />;
}

export function JsonWidget(props: ColumnWidgetProps) {
  return <MultilineWidget {...props} isCode />;
}

/** For the `json` format in the schema. An empty field is NULL. */
export function isJson(value: unknown) {
  try {
    JSON.parse(String(value));
    return true;
  } catch {
    return false;
  }
}

export function ChoiceWidget(props: ColumnWidgetProps) {
  const { id, name, schema, xForm, value, error, disabled, onBlur, onChange } =
    useSchemaWidget(props);
  const nullable = xForm.widgetProps?.nullable === true;
  const choices = (schema.enum ?? []).filter((choice) => choice !== null);

  return (
    <Select
      data-field-path={props.path}
      id={id}
      name={name}
      label={schema.title}
      hint={schema.description}
      error={error}
      disabled={disabled}
      value={value ?? ''}
      onBlur={onBlur}
      onChange={onChange}
    >
      <option value="" disabled={!nullable}>
        {nullable ? 'NULL' : 'Select…'}
      </option>
      {/* A row can be older than the check. */}
      {value && !choices.includes(value) && (
        <option value={value}>{value}</option>
      )}
      {choices.map((choice) => (
        <option key={choice} value={choice}>
          {choice}
        </option>
      ))}
    </Select>
  );
}
