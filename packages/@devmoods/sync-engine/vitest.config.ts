import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    setupFiles: ['./src/setupTests.ts'],
    globalSetup: ['./src/setupTests.global.ts'],
    globals: true,
    restoreMocks: true,
    unstubGlobals: true,
    coverage: {
      include: ['src/**/*.ts'],
      exclude: ['src/setupTests*.ts', 'src/__tests__/**'],
      thresholds: {
        100: true,
      },
    },
  },
});
