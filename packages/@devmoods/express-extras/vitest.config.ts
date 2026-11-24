import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests.ts'],
    globalSetup: ['./src/setupTests.global.ts'],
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
