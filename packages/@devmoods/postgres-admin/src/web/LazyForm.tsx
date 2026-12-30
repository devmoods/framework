import { CircularProgress } from '@devmoods/ui';
import { queryOptions, useQuery } from '@tanstack/react-query';
import { type ReactNode } from 'react';

import type * as Forms from './Forms.js';

export const forms = queryOptions({
  queryKey: ['forms'],
  queryFn: () => import('./Forms.js'),
  staleTime: Infinity,
  networkMode: 'always',
  throwOnError: true,
});

// A Suspense fallback here can delay the first form by 300 ms.
export function LazyForm({
  children,
}: {
  children: (components: typeof Forms) => ReactNode;
}) {
  const { data } = useQuery(forms);
  if (!data) {
    return <CircularProgress />;
  }

  return <data.FormProvider>{children(data)}</data.FormProvider>;
}
