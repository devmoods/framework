import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests.ts'],
    globalSetup: ['./src/setupTests.global.ts'],
    globals: true,
    restoreMocks: true,
    coverage: {
      thresholds: {
        statements: 94,
        functions: 97,
        branches: 94,
        lines: 94,
      },
    },
  },
});
