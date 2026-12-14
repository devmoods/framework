import { useFormat } from '@devmoods/ui';

/** A `YYYY-MM-DD` day, as the locale from `LocaleProvider` writes it. */
export function Day({ day }: { day: string }) {
  const { formatDate } = useFormat();
  return <time dateTime={day}>{formatDate(day, { dateStyle: 'long' })}</time>;
}
