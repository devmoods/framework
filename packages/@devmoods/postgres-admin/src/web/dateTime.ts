import { format, isValid } from 'date-fns';

/** A date and time as a clock shows it: `yyyy-MM-dd` and `HH:mm:ss`. */
export interface ClockTime {
  date: string;
  time: string;
}

/**
 * False for dates that the date picker can not show, like 'infinity',
 * '0044-03-15 BC', and years after 9999 or before 100.
 */
export function isPlainDate(value: string) {
  return /^(?!00)\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * Reads a `timestamp` or `timestamptz` from Postgres. A `timestamptz` is given
 * in the time zone of the browser. Null for a value the pickers can not show.
 */
export function parseTimestamp(
  value: string,
  hasTimeZone: boolean,
): ClockTime | null {
  const match =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.\d+)?(Z|[+-]\d{2}(?::\d{2})?)?$/.exec(
      value,
    );
  const [, date, time, offset = ''] = match ?? [];

  if (!date || !isPlainDate(date)) {
    return null;
  }

  if (!hasTimeZone) {
    return { date, time };
  }

  // Postgres writes +01 in a column default, but Date needs +01:00.
  const zone = /^[+-]\d{2}$/.test(offset) ? `${offset}:00` : offset;
  const instant = new Date(`${date}T${time}${zone}`);

  return isValid(instant)
    ? {
        date: format(instant, 'yyyy-MM-dd'),
        time: format(instant, 'HH:mm:ss'),
      }
    : null;
}

/** The opposite of `parseTimestamp()`. */
export function toTimestamp({ date, time }: ClockTime, hasTimeZone: boolean) {
  const value = `${date}T${time}`;
  return hasTimeZone ? new Date(value).toISOString() : value;
}

/**
 * The new value when the user picks a time. The same time again gives the old
 * value, as the pickers do not show its microseconds.
 */
export function updateTimestamp(
  value: string | null,
  next: ClockTime | null,
  hasTimeZone: boolean,
): string | null {
  const current = value ? parseTimestamp(value, hasTimeZone) : null;

  if (next && next.date === current?.date && next.time === current.time) {
    return value;
  }

  return next && toTimestamp(next, hasTimeZone);
}
