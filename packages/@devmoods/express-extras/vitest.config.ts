import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests.ts'],
    globalSetup: ['./src/setupTests.global.ts'],
    globals: true,
    restoreMocks: true,
    coverage: {
      thresholds: {
        statements: 92,
        functions: 97,
        branches: 90,
        lines: 92,
      },
    },
  },
});
