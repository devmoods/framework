/**
 * A stay is whole days, so dates are plain `YYYY-MM-DD` strings everywhere.
 * That keeps time zones out of it, and they sort and compare as strings.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

const toUtc = (date: string) => new Date(`${date}T00:00:00Z`);

const toIsoDate = (date: Date) => date.toISOString().slice(0, 10);

export function isIsoDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = toUtc(value);
  // 2026-02-31 parses as March 3rd in some engines, and as invalid in others.
  return !Number.isNaN(date.getTime()) && toIsoDate(date) === value;
}

/** Today where the cabins are. */
export function today(now = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Oslo',
  }).format(now);
}

export function addDays(date: string, days: number) {
  return toIsoDate(new Date(toUtc(date).getTime() + days * DAY_MS));
}

export function countNights(checkIn: string, checkOut: string) {
  return Math.round(
    (toUtc(checkOut).getTime() - toUtc(checkIn).getTime()) / DAY_MS,
  );
}

const format = (date: string, options: Intl.DateTimeFormatOptions) =>
  new Intl.DateTimeFormat('en-GB', { ...options, timeZone: 'UTC' }).format(
    toUtc(date),
  );

export function formatDate(date: string) {
  return format(date, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function formatDateRange(from: string, to: string) {
  if (from.slice(0, 7) === to.slice(0, 7)) {
    return `${format(from, { day: 'numeric' })}–${formatDate(to)}`;
  }
  if (from.slice(0, 4) === to.slice(0, 4)) {
    return `${format(from, { day: 'numeric', month: 'short' })} – ${formatDate(to)}`;
  }
  return `${formatDate(from)} – ${formatDate(to)}`;
}

/** A `YYYY-MM-DD` string from a date picker, which uses local time. */
export function fromLocalDate(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}
