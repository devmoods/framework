/**
 * A dugnad is on a day, not at a time, so days are `YYYY-MM-DD` strings.
 * `DatePicker` from @devmoods/ui gives a `Date` at local midnight.
 */

export function isDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/** The day of a local `Date`, like `DatePicker` gives. */
export function toDay(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const dayOfMonth = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${dayOfMonth}`;
}

/** Local midnight of the day, for `DatePicker` and `formatDate`. */
export function fromDay(day: string) {
  const [year, month, dayOfMonth] = day.split('-').map(Number);
  return new Date(year!, month! - 1, dayOfMonth);
}
