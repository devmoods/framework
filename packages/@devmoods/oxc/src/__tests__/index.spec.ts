import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import ts from 'typescript';

import { oxlintConfig } from '../index.js';
import { plugin } from '../plugin.js';

test('the lint config loads the devmoods plugin from next to it', () => {
  expect(oxlintConfig.jsPlugins).toContainEqual({
    name: 'devmoods',
    specifier: fileURLToPath(new URL('../plugin.js', import.meta.url)),
  });
  expect(plugin.meta.name).toBe('devmoods');
});

test('sql-raw-literal is on, no-config-at-import is not', () => {
  expect(oxlintConfig.rules?.['devmoods/sql-raw-literal']).toBe('error');
  expect(oxlintConfig.rules).not.toHaveProperty('devmoods/no-config-at-import');
});

test('the plugin loads nothing at run time', async () => {
  // Every lint run loads it. With verbatimModuleSyntax, an inline `type`
  // import would stay in the output as `import {} from '...'`.
  const source = await readFile(
    new URL('../plugin.ts', import.meta.url),
    'utf8',
  );
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      verbatimModuleSyntax: true,
    },
  });
  expect(outputText).not.toMatch(/^import /m);
});
