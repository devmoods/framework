import { oxlintConfig } from '@devmoods/oxc';
import { defineConfig } from 'oxlint';

export default defineConfig({
  ...oxlintConfig,
  rules: {
    ...oxlintConfig.rules,
    // On in @devmoods/oxc, off here until the code that uses `any` is fixed.
    '@typescript-eslint/no-explicit-any': 'off',
  },
});
