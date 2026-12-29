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

function dateFormatter(locale: string, options: Intl.DateTimeFormatOptions) {
  let formatter: Intl.DateTimeFormat;

  return (date: Date) => {
    formatter ??= new Intl.DateTimeFormat(locale, options);
    return formatter.format(date);
  };
}

const formatOsloDate = dateFormatter('sv-SE', { timeZone: 'Europe/Oslo' });

/** Today where the cabins are. */
export function today(now = new Date()) {
  return formatOsloDate(now);
}

export function addDays(date: string, days: number) {
  return toIsoDate(new Date(toUtc(date).getTime() + days * DAY_MS));
}

export function countNights(checkIn: string, checkOut: string) {
  return Math.round(
    (toUtc(checkOut).getTime() - toUtc(checkIn).getTime()) / DAY_MS,
  );
}

const formatDay = dateFormatter('en-GB', { day: 'numeric', timeZone: 'UTC' });
const formatDayMonth = dateFormatter('en-GB', {
  day: 'numeric',
  month: 'short',
  timeZone: 'UTC',
});
const formatDayMonthYear = dateFormatter('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

export function formatDate(date: string) {
  return formatDayMonthYear(toUtc(date));
}

export function formatDateRange(from: string, to: string) {
  if (from.slice(0, 7) === to.slice(0, 7)) {
    return `${formatDay(toUtc(from))}–${formatDate(to)}`;
  }
  if (from.slice(0, 4) === to.slice(0, 4)) {
    return `${formatDayMonth(toUtc(from))} – ${formatDate(to)}`;
  }
  return `${formatDate(from)} – ${formatDate(to)}`;
}

/** A `YYYY-MM-DD` string from a date picker, which uses local time. */
export function fromLocalDate(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}
