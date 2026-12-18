import { oxlintConfig } from '@devmoods/oxc';
import { defineConfig } from 'oxlint';

export default defineConfig({
  ...oxlintConfig,
  rules: {
    ...oxlintConfig.rules,
    // On in @devmoods/oxc, off here until the code that uses `any` and `{}`
    // is fixed.
    '@typescript-eslint/no-explicit-any': 'off',
    '@typescript-eslint/no-empty-object-type': 'off',
  },
  overrides: [
    ...(oxlintConfig.overrides ?? []),
    {
      // Tools like Vite plugins and code generators import the packages
      // without loading the config. See express-extras' import.spec.ts.
      files: ['packages/@devmoods/*/src/**'],
      rules: { 'devmoods/no-config-at-import': 'error' },
    },
    {
      // Tests load the config before they import anything.
      files: ['**/__tests__/**', '**/setupTests*'],
      rules: { 'devmoods/no-config-at-import': 'off' },
    },
  ],
});
