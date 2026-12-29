/** Days are `YYYY-MM-DD` strings: a trip starts on a day, not at a time. */

const toUtc = (day: string) => new Date(`${day}T00:00:00Z`);

export function isDay(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const date = toUtc(value);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

export function toDay(date: Date) {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const dayOfMonth = String(date.getDate()).padStart(2, '0');
  const year = String(date.getFullYear()).padStart(4, '0');
  return `${year}-${month}-${dayOfMonth}`;
}

/** Midnight of the day in local time, the opposite of `toDay()`. */
export function fromDay(day: string) {
  const [year, month, dayOfMonth] = day.split('-').map(Number);
  // Not `new Date(year, …)`, which reads years 0 to 99 as 1900 to 1999.
  const date = new Date(0);
  date.setFullYear(year!, month! - 1, dayOfMonth);
  date.setHours(0, 0, 0, 0);
  return date;
}

export function addDays(day: string, count: number) {
  const date = toUtc(day);
  date.setUTCDate(date.getUTCDate() + count);
  return date.toISOString().slice(0, 10);
}

/** All the days from `from` to `to`. At most 60, so a typo does no harm. */
export function listDays(from: string, to: string) {
  const days: string[] = [];

  for (let day = from; day <= to && days.length < 60; day = addDays(day, 1)) {
    days.push(day);
  }
  return days;
}

function dayFormatter(options: Intl.DateTimeFormatOptions) {
  let formatter: Intl.DateTimeFormat | undefined;

  return (day: string) => {
    formatter ??= new Intl.DateTimeFormat('en-GB', {
      ...options,
      timeZone: 'UTC',
    });
    return formatter.format(toUtc(day));
  };
}

export const formatDay = dayFormatter({
  weekday: 'long',
  day: 'numeric',
  month: 'long',
});

const shortDay = dayFormatter({ day: 'numeric', month: 'short' });
const dayOfMonth = dayFormatter({ day: 'numeric' });

export function formatDays(from: string | null, to: string | null) {
  if (!from) {
    return 'No dates yet';
  }
  if (!to || to === from) {
    return shortDay(from);
  }
  return from.slice(0, 7) === to.slice(0, 7)
    ? `${dayOfMonth(from)}–${shortDay(to)}`
    : `${shortDay(from)} – ${shortDay(to)}`;
}
