import { useLocale } from '@devmoods/ui';
import { formatDate } from '@devmoods/ui/format';

import { fromDay } from '../../shared/days.js';

/**
 * A `YYYY-MM-DD` day, as the locale writes it. `formatDate` does not read
 * the locale from `LocaleProvider`, so it is passed here.
 */
export function Day({ day }: { day: string }) {
  const locale = useLocale();
  return <>{formatDate(fromDay(day), { locale, dateStyle: 'long' })}</>;
}
