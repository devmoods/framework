import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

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

test('any and {} are errors, except in generated files', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'devmoods-oxc-'));
  try {
    // Without the devmoods plugin, which is only built in dist/, and without
    // type information, which these rules do not need.
    const { jsPlugins: _, options: __, ...config } = oxlintConfig;
    config.rules = Object.fromEntries(
      Object.entries(config.rules ?? {}).filter(
        ([name]) => !name.startsWith('devmoods/'),
      ),
    );
    await writeFile(join(dir, 'oxlintrc.json'), JSON.stringify(config));
    await writeFile(
      join(dir, 'code.ts'),
      [
        'export const a: any = 1;',
        'interface B { b: 1 }',
        'export interface C extends B {}',
        'export interface D {}',
        'export const e: {} = 1;',
      ].join('\n'),
    );
    await writeFile(
      join(dir, 'db.gen.ts'),
      [
        'export interface Row { data: Record<string, any> }',
        'export interface DB {}',
      ].join('\n'),
    );

    const oxlint = fileURLToPath(
      new URL('../../node_modules/.bin/oxlint', import.meta.url),
    );
    const output = await promisify(execFile)(
      oxlint,
      ['-c', 'oxlintrc.json', '-f', 'json', 'code.ts', 'db.gen.ts'],
      { cwd: dir },
    ).catch((error: { code?: unknown; stdout: string }) => {
      // oxlint exits with 1 when it finds errors.
      if (error.code !== 1) {
        throw error;
      }
      return error;
    });
    const { diagnostics } = JSON.parse(output.stdout) as {
      diagnostics: {
        code: string;
        filename: string;
        labels: { span: { line: number } }[];
      }[];
    };
    const found = diagnostics
      .filter((d) => /no-explicit-any|no-empty-object-type/.test(d.code))
      .map((d) => `${d.filename}:${d.labels[0]?.span.line} ${d.code}`)
      .sort();

    expect(found).toEqual([
      'code.ts:1 typescript(no-explicit-any)',
      'code.ts:4 typescript(no-empty-object-type)',
      'code.ts:5 typescript(no-empty-object-type)',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
