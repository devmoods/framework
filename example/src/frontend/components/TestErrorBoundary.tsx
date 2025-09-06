import { Button, ClientOnly, useBoolean } from '@devmoods/ui';

const Throw = () => {
  throw new Error('Test Error');
};

export function TestErrorBoundary() {
  const raise = useBoolean();
  return (
    <>
      <ClientOnly>{raise.value && <Throw />}</ClientOnly>
      <Button
        size="s"
        variant="outlined"
        intent="danger"
        onClick={raise.toggle}
      >
        Raise
      </Button>
    </>
  );
}
