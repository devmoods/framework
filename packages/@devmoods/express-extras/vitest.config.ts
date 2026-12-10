import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests.ts'],
    globalSetup: ['./src/setupTests.global.ts'],
    // A random free port. Test files run at the same time, and a PORT from
    // the shell (a dev server, a worktree) would make them clash.
    env: { PORT: '0' },
    globals: true,
    restoreMocks: true,
    typecheck: {
      enabled: true,
      tsconfig: './tsconfig.typecheck.json',
    },
    coverage: {
      thresholds: {
        100: true,
      },
    },
  },
});
