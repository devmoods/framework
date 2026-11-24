import { Button, EmptyState } from '@devmoods/ui';

export function ErrorPage() {
  return (
    <main className="page">
      <EmptyState
        title="Something went wrong"
        description="Your trips are safe on this device."
        actions={
          <Button as="a" href="/">
            To my trips
          </Button>
        }
      />
    </main>
  );
}
