import { formatDate as format } from '@devmoods/ui/format';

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
  return format(now, { timeZone: 'Europe/Oslo' });
}

export function addDays(date: string, days: number) {
  return toIsoDate(new Date(toUtc(date).getTime() + days * DAY_MS));
}

export function countNights(checkIn: string, checkOut: string) {
  return Math.round(
    (toUtc(checkOut).getTime() - toUtc(checkIn).getTime()) / DAY_MS,
  );
}

export function formatDate(date: string) {
  return format(date, { format: 'd MMM yyyy' });
}

export function formatDateRange(from: string, to: string) {
  const sameMonth = from.slice(0, 7) === to.slice(0, 7);
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  const start = sameMonth
    ? format(from, { format: 'd' })
    : sameYear
      ? format(from, { format: 'd MMM' })
      : formatDate(from);
  const end = formatDate(to);

  if (!start || !end) {
    return '';
  }
  return sameMonth ? `${start}–${end}` : `${start} – ${end}`;
}

/** A `YYYY-MM-DD` string from a date picker, which uses local time. */
export function fromLocalDate(date: Date) {
  return format(date);
}
