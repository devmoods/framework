import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: [
      {
        // A TypeScript migration imports the package by its name. Else the
        // tests load `dist/` too, and it counts in the coverage.
        find: /^@devmoods\/postgres$/,
        replacement: fileURLToPath(new URL('./src/index.ts', import.meta.url)),
      },
    ],
  },
  test: {
    setupFiles: ['./src/setupTests.ts', './src/__tests__/traceCollector.ts'],
    globalSetup: ['./src/setupTests.global.ts'],
    globals: true,
    // Vitest only strips types from the other tests. These are checked.
    typecheck: {
      enabled: true,
      include: ['src/**/*.spec-d.ts'],
      tsconfig: './tsconfig.types.json',
    },
    coverage: {
      thresholds: { 100: true },
    },
  },
});
