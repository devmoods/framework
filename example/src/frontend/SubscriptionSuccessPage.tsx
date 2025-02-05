import { useQuery } from '@devmoods/ui';

import { fetch } from './fetch.js';

export function SubscriptionSuccessPage() {
  const { loading } = useQuery(async (signal) => {
    const response = await fetch('/subscriptions/success', {
      signal,
    });

    return response.jsonData!;
  }, []);

  if (loading) {
    return;
  }

  return (
    <div>
      <h1>Subscribed</h1>
    </div>
  );
}
