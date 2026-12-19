import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests.ts', './src/__tests__/traceCollector.ts'],
    globalSetup: ['./src/setupTests.global.ts'],
    globals: true,
    restoreMocks: true,
    unstubGlobals: true,
    // Vitest only strips types from the other tests. These are checked.
    typecheck: {
      enabled: true,
      include: ['src/**/*.spec-d.ts'],
      tsconfig: './tsconfig.types.json',
    },
    coverage: {
      include: ['src/**/*.ts'],
      exclude: ['src/setupTests*.ts', 'src/__tests__/**'],
      thresholds: {
        100: true,
      },
    },
  },
});
