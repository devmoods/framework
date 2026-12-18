import { defineConfig } from 'vitest/config';

// The config runs in the main process, before the test workers start, and
// they get its process.env. Variables that are set already win.
process.loadEnvFile('.env.test');

export default defineConfig({
  test: {
    setupFiles: [
      './src/setupTests.ts',
      './src/__tests__/pubsubTraceCollector.ts',
    ],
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
