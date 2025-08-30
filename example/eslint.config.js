import config from '@devmoods/eslint-config/react.js';

export default [
  ...config,
  {
    files: ['src/types/api-gen/**/*'],
    rules: {
      '@typescript-eslint/ban-ts-comment': 'off',
      '@typescript-eslint/no-shadow': 'off',
      'no-restricted-syntax': 'off',
    },
  },
];
