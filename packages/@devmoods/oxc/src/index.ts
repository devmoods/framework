import { fileURLToPath } from 'node:url';

import { defineConfig as defineOxfmtConfig } from 'oxfmt';
import { defineConfig as defineOxlintConfig } from 'oxlint';

export const oxfmtConfig = defineOxfmtConfig({
  singleQuote: true,
  printWidth: 80,
  sortPackageJson: false,
  ignorePatterns: [],
  sortImports: {
    customGroups: [
      {
        groupName: 'scss',
        selector: 'style',
        elementNamePattern: ['**/*.scss'],
      },
    ],
    newlinesBetween: true,
    groups: [
      'scss',
      'style',
      'type-import',
      'type-builtin',
      'value-builtin',
      'type-external',
      'value-external',
      'type-internal',
      'value-internal',
      'type-index',
      'type-sibling',
      'type-parent',
      'value-index',
      'value-sibling',
      'value-parent',
      'unknown',
    ],
  },
});

export const oxlintConfig = defineOxlintConfig({
  // Rules that need type information, like typescript/no-deprecated. Runs
  // tsgolint from the oxlint-tsgolint peer dependency.
  options: {
    typeAware: true,
  },
  plugins: ['typescript', 'jsx-a11y', 'react', 'oxc', 'unicorn', 'promise'],
  // Our own rules, from ./plugin.ts.
  jsPlugins: [
    {
      name: 'devmoods',
      specifier: fileURLToPath(new URL('./plugin.js', import.meta.url)),
    },
  ],
  categories: {
    correctness: 'off',
  },
  env: {
    builtin: true,
  },
  rules: {
    'constructor-super': 'error',
    'for-direction': 'error',
    'no-async-promise-executor': 'error',
    'no-case-declarations': 'error',
    'no-class-assign': 'error',
    'no-compare-neg-zero': 'error',
    'no-cond-assign': 'error',
    'no-const-assign': 'error',
    'no-constant-binary-expression': 'error',
    'no-constant-condition': 'error',
    'no-control-regex': 'error',
    'no-debugger': 'error',
    'no-delete-var': 'error',
    'no-dupe-class-members': 'error',
    'no-dupe-else-if': 'error',
    'no-dupe-keys': 'error',
    'no-duplicate-case': 'error',
    'no-empty': 'error',
    'no-empty-character-class': 'error',
    'no-empty-pattern': 'off',
    'no-empty-static-block': 'error',
    'no-ex-assign': 'error',
    'no-extra-boolean-cast': 'error',
    'no-fallthrough': 'error',
    'no-func-assign': 'error',
    'no-global-assign': 'error',
    'no-import-assign': 'error',
    'no-invalid-regexp': 'error',
    'no-irregular-whitespace': 'error',
    'no-loss-of-precision': 'error',
    'no-misleading-character-class': 'error',
    'no-new-native-nonconstructor': 'error',
    'no-nonoctal-decimal-escape': 'error',
    'no-obj-calls': 'error',
    'no-prototype-builtins': 'error',
    'no-redeclare': 'error',
    'no-regex-spaces': 'error',
    'no-self-assign': 'error',
    'no-setter-return': 'error',
    'no-shadow-restricted-names': 'error',
    'no-sparse-arrays': 'error',
    'no-this-before-super': 'error',
    'no-unexpected-multiline': 'error',
    'no-unsafe-finally': 'error',
    'no-unsafe-negation': 'error',
    'no-unsafe-optional-chaining': 'error',
    'no-unused-labels': 'error',
    'no-unused-private-class-members': 'error',
    'no-unused-vars': ['error', { varsIgnorePattern: 'Assertions' }],
    'no-useless-backreference': 'error',
    'no-useless-catch': 'error',
    'no-useless-escape': 'error',
    'no-with': 'error',
    'require-yield': 'error',
    'use-isnan': 'error',
    'valid-typeof': 'error',
    '@typescript-eslint/ban-ts-comment': 'error',
    'no-array-constructor': 'error',
    '@typescript-eslint/no-duplicate-enum-values': 'error',
    // `interface Config extends ConfigFromDefs<typeof appConfig> {}` adds
    // to an interface from another module, so one `extends` is allowed.
    '@typescript-eslint/no-empty-object-type': [
      'error',
      { allowInterfaces: 'with-single-extends' },
    ],
    '@typescript-eslint/no-explicit-any': 'error',
    '@typescript-eslint/no-extra-non-null-assertion': 'error',
    '@typescript-eslint/no-misused-new': 'error',
    '@typescript-eslint/no-namespace': 'error',
    '@typescript-eslint/no-non-null-asserted-optional-chain': 'error',
    '@typescript-eslint/no-require-imports': 'error',
    '@typescript-eslint/no-this-alias': 'error',
    '@typescript-eslint/no-unnecessary-type-constraint': 'error',
    '@typescript-eslint/no-unsafe-declaration-merging': 'error',
    '@typescript-eslint/no-unsafe-function-type': 'error',
    'no-unused-expressions': 'error',
    '@typescript-eslint/no-wrapper-object-types': 'error',
    '@typescript-eslint/prefer-as-const': 'error',
    '@typescript-eslint/prefer-namespace-keyword': 'error',
    '@typescript-eslint/triple-slash-reference': 'error',
    '@typescript-eslint/no-deprecated': 'error',

    // sql.raw() with anything but a string literal can let user input into
    // the SQL.
    'devmoods/sql-raw-literal': 'error',

    // Promises: a rejection nobody handles crashes the process or is lost,
    // and an async assertion without await can fail after the test passed.
    '@typescript-eslint/no-floating-promises': 'error',
    // `if (promise)` is always true. Async callbacks where void is expected
    // are common and fine with Express 5 and React, so they are allowed.
    '@typescript-eslint/no-misused-promises': [
      'error',
      { checksVoidReturn: false },
    ],
    '@typescript-eslint/await-thenable': 'error',
    // `return promise` in a try block skips the catch and finally.
    '@typescript-eslint/return-await': [
      'error',
      'error-handling-correctness-only',
    ],
    'promise/no-multiple-resolved': 'error',
    'promise/no-new-statics': 'error',
    'promise/no-return-in-finally': 'error',
    'promise/valid-params': 'error',
    'unicorn/no-await-in-promise-methods': 'error',

    // A new member of a union must be handled in every switch over it.
    '@typescript-eslint/switch-exhaustiveness-check': 'error',
    // [10, 9].sort() gives [10, 9]
    '@typescript-eslint/require-array-sort-compare': [
      'error',
      { ignoreStringArrays: true },
    ],
    '@typescript-eslint/no-for-in-array': 'error',
    '@typescript-eslint/no-array-delete': 'error',
    '@typescript-eslint/no-misused-spread': 'error',
    '@typescript-eslint/no-unsafe-unary-minus': 'error',
    '@typescript-eslint/no-implied-eval': 'error',
    'no-eval': 'error',
    'array-callback-return': 'error',
    'no-constructor-return': 'error',
    'no-self-compare': 'error',
    'no-template-curly-in-string': 'error',
    'no-unassigned-vars': 'error',
    'no-unreachable': 'error',
    // Keep the original error as `cause` when throwing a new one in a catch.
    'preserve-caught-error': 'error',
    'oxc/bad-comparison-sequence': 'error',
    'oxc/bad-min-max-func': 'error',
    'oxc/bad-object-literal-comparison': 'error',
    'oxc/bad-replace-all-arg': 'error',
    'oxc/const-comparisons': 'error',
    'oxc/double-comparisons': 'error',
    'oxc/missing-throw': 'error',
    'oxc/number-arg-out-of-range': 'error',
    'oxc/uninvoked-array-callback': 'error',
    // Spreading into an accumulator in a loop or reduce is O(n²).
    'oxc/no-accumulating-spread': 'error',
    'unicorn/no-accessor-recursion': 'error',
    'unicorn/no-invalid-fetch-options': 'error',
    'unicorn/no-invalid-remove-event-listener': 'error',

    'react/checked-requires-onchange-or-readonly': 'error',
    'react/iframe-missing-sandbox': 'error',
    'react/jsx-key': 'error',
    'react/jsx-no-comment-textnodes': 'error',
    // A new object every render re-renders every consumer.
    'react/jsx-no-constructed-context-values': 'error',
    'react/jsx-no-duplicate-props': 'error',
    'react/jsx-no-script-url': 'error',
    'react/jsx-no-target-blank': 'error',
    'react/no-array-index-key': 'error',
    'react/no-children-prop': 'error',
    'react/no-danger-with-children': 'error',
    'react/no-unknown-property': 'error',
    // A component defined in another loses its state on every render.
    // Render props like `renderItem` and an error boundary's `fallback` are
    // called as functions, not mounted, so they are allowed.
    'react/no-unstable-nested-components': [
      'error',
      { propNamePattern: '{render*,fallback}' },
    ],
    'react/void-dom-elements-no-children': 'error',

    'jsx-a11y/alt-text': 'error',
    'jsx-a11y/anchor-has-content': 'error',
    'jsx-a11y/anchor-is-valid': 'error',
    'jsx-a11y/aria-activedescendant-has-tabindex': 'error',
    'jsx-a11y/aria-props': 'error',
    'jsx-a11y/aria-proptypes': 'error',
    'jsx-a11y/aria-role': 'error',
    'jsx-a11y/aria-unsupported-elements': 'error',
    'jsx-a11y/autocomplete-valid': 'error',
    'jsx-a11y/click-events-have-key-events': 'error',
    'jsx-a11y/heading-has-content': 'error',
    'jsx-a11y/html-has-lang': 'error',
    'jsx-a11y/iframe-has-title': 'error',
    'jsx-a11y/img-redundant-alt': 'error',
    'jsx-a11y/label-has-associated-control': 'error',
    'jsx-a11y/media-has-caption': 'error',
    'jsx-a11y/mouse-events-have-key-events': 'error',
    'jsx-a11y/no-access-key': 'error',
    'jsx-a11y/no-distracting-elements': 'error',
    'jsx-a11y/no-noninteractive-tabindex': [
      'error',
      { tags: [], roles: ['tabpanel'], allowExpressionValues: true },
    ],
    'jsx-a11y/no-redundant-roles': 'error',
    'jsx-a11y/no-static-element-interactions': [
      'error',
      {
        allowExpressionValues: true,
        handlers: [
          'onClick',
          'onMouseDown',
          'onMouseUp',
          'onKeyPress',
          'onKeyDown',
          'onKeyUp',
        ],
      },
    ],
    'jsx-a11y/role-has-required-aria-props': 'error',
    'jsx-a11y/role-supports-aria-props': 'error',
    'jsx-a11y/scope': 'error',
    'jsx-a11y/tabindex-no-positive': 'error',
    'react/display-name': 'error',
    'react/jsx-curly-brace-presence': 'error',
    'react/jsx-boolean-value': 'error',
    'react/self-closing-comp': 'error',
    'react-hooks/exhaustive-deps': 'error',
    'react-hooks/rules-of-hooks': 'error',
    'no-restricted-imports': [
      'error',
      {
        patterns: [
          {
            group: ['react'],
            importNames: ['default'],
            message: "Do not import 'React'",
          },
          {
            group: ['react'],
            importNames: ['FunctionComponent', 'FC', 'PropsWithChildren'],
            message: 'Annotate the props',
          },
        ],
      },
    ],
  },
  ignorePatterns: [
    '**/playwright-report/**',
    '**/build/**',
    '**/coverage/**',
    '**/dist/**',
    '**/snap/**',
    '**/vite.config.*.timestamp-*.*',
    '**/api-gen/**',
  ],
  overrides: [
    {
      files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
      rules: {
        'constructor-super': 'off',
        'no-class-assign': 'off',
        'no-const-assign': 'off',
        'no-dupe-class-members': 'off',
        'no-dupe-keys': 'off',
        'no-func-assign': 'off',
        'no-import-assign': 'off',
        'no-new-native-nonconstructor': 'off',
        'no-obj-calls': 'off',
        'no-redeclare': 'off',
        'no-setter-return': 'off',
        'no-this-before-super': 'off',
        'no-unsafe-negation': 'off',
        'no-var': 'error',
        'no-with': 'off',
        'prefer-const': 'error',
        'prefer-rest-params': 'error',
        'prefer-spread': 'error',
      },
    },
    {
      files: ['**/*.{js,jsx,mjs,ts,tsx,mts}'],
      rules: {
        '@typescript-eslint/consistent-type-definitions': 'error',
        '@typescript-eslint/consistent-type-imports': [
          'error',
          { fixStyle: 'inline-type-imports' },
        ],
        '@typescript-eslint/explicit-module-boundary-types': 'off',
        '@typescript-eslint/no-empty-interface': 'off',
        '@typescript-eslint/no-inferrable-types': 'off',
        '@typescript-eslint/no-non-null-assertion': 'off',
        eqeqeq: ['error', 'always', { null: 'ignore' }],
        'import/no-default-export': 'error',
        'import/no-mutable-exports': 'error',
        'import/consistent-type-specifier-style': ['error', 'prefer-inline'],
        'import/no-duplicates': ['error', { preferInline: true }],
        'import/no-named-as-default-member': 'off',
        // Blank lines, fixed with `oxlint --fix`. The fixes only add blank
        // lines, which Oxfmt keeps. No `considerComments`: it wants a blank
        // line between an import and a comment above the next import, and
        // Oxfmt takes it away.
        'import/newline-after-import': 'error',
        'devmoods/padding-between-functions': 'error',
        'devmoods/padding-before-loops': 'error',
        curly: 'error',
        'no-console': 'error',
        'no-dupe-keys': 'error',
        'no-empty': ['error', { allowEmptyCatch: true }],
        'no-var': 'error',
        'prefer-template': 'error',
        'no-unused-vars': ['error', { ignoreRestSiblings: true }],
        'no-empty-function': 'off',
        'no-shadow': 'error',
      },
      env: {
        es2022: true,
        browser: true,
        node: true,
      },
      plugins: ['import'],
    },
    {
      files: [
        '**/*.{spec,test}.{js,jsx,mjs,ts,tsx,mts}',
        // Type tests
        '**/*.{spec,test}-d.{ts,tsx,mts}',
      ],
      rules: {
        // A test.only left in skips all the other tests.
        'vitest/no-focused-tests': 'error',
        // Two tests with one name: a failure can point to the wrong one.
        'vitest/no-identical-title': 'error',
        'vitest/valid-describe-callback': 'error',
        // A blank line around tests, suites, hooks and groups of expect().
        // Works for Playwright's test.describe() and test.beforeEach() too.
        'vitest/padding-around-all': 'error',
      },
      plugins: ['vitest'],
    },
    {
      // Generated tests. Only test files, so no other file gets the vitest
      // plugin.
      files: [
        '**/*.gen*.{spec,test}.{js,jsx,mjs,ts,tsx,mts}',
        '**/*.gen*.{spec,test}-d.{ts,tsx,mts}',
      ],
      rules: {
        'vitest/padding-around-all': 'off',
      },
      plugins: ['vitest'],
    },
    {
      files: ['**/*.config.{js,ts,mjs,mts}', '**/*.stories.{js,jsx,ts,tsx}'],
      rules: {
        'import/no-default-export': 'off',
      },
      plugins: ['import'],
    },
    {
      files: ['**/*.gen*'],
      rules: {
        '@typescript-eslint/ban-ts-comment': 'off',
        // The postgres type generator writes `Record<string, any>` for json,
        // and `interface DB {}` when there are no tables.
        '@typescript-eslint/no-explicit-any': 'off',
        '@typescript-eslint/no-empty-object-type': 'off',
        'no-shadow': 'off',
        // Generated code is not formatted by hand.
        'import/newline-after-import': 'off',
        'devmoods/padding-between-functions': 'off',
        'devmoods/padding-before-loops': 'off',
      },
      plugins: ['import'],
    },
  ],
});
