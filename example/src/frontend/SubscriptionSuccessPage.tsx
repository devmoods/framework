import {
  Button,
  Loader,
  Panel,
  ResponsiveMobileAppLayout,
  Stack,
  useQuery,
} from '@devmoods/ui';
import { Link } from 'react-router';

import { SiteHeader } from './components/SiteHeader.js';
import { fetch } from './fetch.js';

export function SubscriptionSuccessPage() {
  const { loading } = useQuery(async (signal) => {
    const response = await fetch('/subscriptions/success', {
      signal,
    });

    return response.jsonData!;
  }, []);

  return (
    <ResponsiveMobileAppLayout maxWidth="700px" header={<SiteHeader />}>
      {loading ? (
        <Stack
          horizontal
          spacing="s"
          alignItems="center"
          paddingTop="xl"
          role="status"
        >
          <Loader inline /> Confirming your subscription…
        </Stack>
      ) : (
        <Stack paddingTop="xl" className="status-stage">
          <Panel padding="xl" className="status-panel">
            <Stack spacing="l">
              <h1>Subscription active</h1>
              <Button as={Link} to="/">
                Back to reviews
              </Button>
            </Stack>
          </Panel>
        </Stack>
      )}
    </ResponsiveMobileAppLayout>
  );
}
