import { ProgressBar } from '@devmoods/ui';
import { zxcvbnOptions, zxcvbnAsync, type ZxcvbnResult } from '@zxcvbn-ts/core';
import { useState, useEffect, useDeferredValue, memo } from 'react';

const options = {};
zxcvbnOptions.setOptions(options);

export function usePasswordStrength(password: string) {
  const [result, setResult] = useState<ZxcvbnResult | null>(null);
  const deferredPassword = useDeferredValue(password);

  useEffect(() => {
    let isCurrent = true;
    zxcvbnAsync(deferredPassword).then(
      (response) => isCurrent && setResult(response),
    );
    return () => {
      isCurrent = false;
    };
  }, [deferredPassword]);

  return result;
}

export const PasswordStrength = memo(function PasswordStrength({
  password,
}: {
  password: string;
}) {
  const result = usePasswordStrength(password);
  const score = !password ? -1 : (result?.score ?? 0);
  const colors = [
    'var(--colors-danger)',
    'var(--colors-warning)',
    'var(--colors-warning)',
    'var(--colors-warning)',
    'var(--colors-success)',
  ];
  return (
    <div style={{ ['--ProgressBar-color' as string]: colors[score]! }}>
      <ProgressBar value={(score + 1) / 5} />
    </div>
  );
});
