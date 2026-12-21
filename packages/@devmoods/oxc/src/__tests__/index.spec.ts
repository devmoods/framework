import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import ts from 'typescript';

import { oxfmtConfig, oxlintConfig } from '../index.js';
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

const bin = (name: string) =>
  fileURLToPath(new URL(`../../node_modules/.bin/${name}`, import.meta.url));

interface Diagnostic {
  code: string;
  filename: string;
  labels: { span: { line: number } }[];
}

/**
 * Writes the files and the shared configs to a new folder, and calls `run`
 * with a function that runs oxlint there. The devmoods plugin is loaded from
 * src/, and there is no type information, which these rules do not need.
 */
async function inFolder(
  files: Record<string, string>,
  run: (
    oxlint: (...args: string[]) => Promise<Diagnostic[]>,
    dir: string,
  ) => Promise<void>,
) {
  const dir = await mkdtemp(join(tmpdir(), 'devmoods-oxc-'));
  try {
    const { options: _, ...config } = oxlintConfig;
    config.jsPlugins = [
      {
        name: 'devmoods',
        specifier: fileURLToPath(new URL('../plugin.ts', import.meta.url)),
      },
    ];
    await writeFile(join(dir, 'oxlintrc.json'), JSON.stringify(config));
    await writeFile(join(dir, '.oxfmtrc.json'), JSON.stringify(oxfmtConfig));
    for (const [name, text] of Object.entries(files)) {
      await writeFile(join(dir, name), text);
    }
    await run(async (...args) => {
      const output = await promisify(execFile)(
        bin('oxlint'),
        ['-c', 'oxlintrc.json', '-f', 'json', ...args],
        { cwd: dir },
      ).catch((error: { code?: unknown; stdout: string }) => {
        // oxlint exits with 1 when it finds errors.
        if (error.code !== 1) {
          throw error;
        }
        return error;
      });
      return (JSON.parse(output.stdout) as { diagnostics: Diagnostic[] })
        .diagnostics;
    }, dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const found = (diagnostics: Diagnostic[], code: RegExp) =>
  diagnostics
    .filter((d) => code.test(d.code))
    .map((d) => `${d.filename}:${d.labels[0]?.span.line} ${d.code}`)
    .sort();

test('any and {} are errors, except in generated files', async () => {
  await inFolder(
    {
      'code.ts': [
        'export const a: any = 1;',
        'interface B { b: 1 }',
        'export interface C extends B {}',
        'export interface D {}',
        'export const e: {} = 1;',
      ].join('\n'),
      'db.gen.ts': [
        'export interface Row { data: Record<string, any> }',
        'export interface DB {}',
      ].join('\n'),
    },
    async (oxlint) => {
      const diagnostics = await oxlint('code.ts', 'db.gen.ts');

      expect(
        found(diagnostics, /no-explicit-any|no-empty-object-type/),
      ).toEqual([
        'code.ts:1 typescript(no-explicit-any)',
        'code.ts:4 typescript(no-empty-object-type)',
        'code.ts:5 typescript(no-empty-object-type)',
      ]);
    },
  );
});

test('the config turns on the blank line rules', () => {
  const rules = (files: string) =>
    oxlintConfig.overrides?.find((o) => o.files.includes(files))?.rules;

  expect(rules('**/*.{js,jsx,mjs,ts,tsx,mts}')).toMatchObject({
    'import/newline-after-import': 'error',
    'devmoods/padding-between-functions': 'error',
    'devmoods/padding-before-loops': 'error',
  });
  expect(rules('**/*.{spec,test}-d.{ts,tsx,mts}')).toMatchObject({
    'vitest/padding-around-all': 'error',
  });
  expect(rules('**/*.gen*')).toMatchObject({
    'import/newline-after-import': 'off',
    'devmoods/padding-between-functions': 'off',
    'devmoods/padding-before-loops': 'off',
  });
  expect(rules('**/*.gen*.{spec,test}.{js,jsx,mjs,ts,tsx,mts}')).toEqual({
    'vitest/padding-around-all': 'off',
  });
});

test('only test files get the vitest plugin', () => {
  const vitestFiles = (oxlintConfig.overrides ?? [])
    .filter((o) => o.plugins?.includes('vitest'))
    .flatMap((o) => o.files);

  expect(vitestFiles).not.toEqual([]);

  for (const files of vitestFiles) {
    expect(files).toMatch(/\*\.\{spec,test\}(-d)?\.\{[a-z,]+\}$/);
  }
});

describe('oxlint --fix adds blank lines', () => {
  const code = {
    before: [
      "'use client';",
      "import { a } from './a.js';",
      '// The comment line is not a gap between two imports.',
      "import { b } from './b.js';",
      'export function f(x: string): string;',
      'export function f(x: unknown) {',
      '  return x;',
      '}',
      'const g = () => {',
      '  const list = String(a).split(`',
      'not code: {',
      '`);',
      '  for (const item of list) {',
      '    use(item);',
      '  }',
      '}; // g',
      '/** h */',
      'function h() {}',
      'const one = () => 1;',
      'const two = () => 2;',
      'export class C {',
      '  get x() {',
      '    return 1;',
      '  }',
      '  set x(value) {',
      '    use(value);',
      '  }',
      '  m() {',
      '    use(this);',
      '  }',
      '}',
      'export { b, g, h, one, two };',
      '',
    ],
    after: [
      "'use client';",
      "import { a } from './a.js';",
      '// The comment line is not a gap between two imports.',
      "import { b } from './b.js';",
      '',
      'export function f(x: string): string;',
      'export function f(x: unknown) {',
      '  return x;',
      '}',
      '',
      'const g = () => {',
      '  const list = String(a).split(`',
      'not code: {',
      '`);',
      '',
      '  for (const item of list) {',
      '    use(item);',
      '  }',
      '}; // g',
      '',
      '/** h */',
      'function h() {}',
      'const one = () => 1;',
      'const two = () => 2;',
      'export class C {',
      '  get x() {',
      '    return 1;',
      '  }',
      '  set x(value) {',
      '    use(value);',
      '  }',
      '',
      '  m() {',
      '    use(this);',
      '  }',
      '}',
      'export { b, g, h, one, two };',
      '',
    ],
  };
  const spec = {
    before: [
      "import { afterEach, describe, expect, test } from 'vitest';",
      "describe('a', () => {",
      '  afterEach(() => {});',
      "  test('b', () => {",
      '    const value = 1;',
      '    expect(value).toBe(1);',
      '    expect.assertions(1);',
      '    use(value);',
      '  });',
      '  // About c',
      "  test('c', () => {});",
      '});',
      '',
    ],
    after: [
      "import { afterEach, describe, expect, test } from 'vitest';",
      '',
      "describe('a', () => {",
      '  afterEach(() => {});',
      '',
      "  test('b', () => {",
      '    const value = 1;',
      '',
      '    expect(value).toBe(1);',
      '    expect.assertions(1);',
      '',
      '    use(value);',
      '  });',
      '',
      '  // About c',
      "  test('c', () => {});",
      '});',
      '',
    ],
  };
  const playwright = {
    before: [
      "import { expect, test } from '@playwright/test';",
      "test.describe('a', () => {",
      '  test.beforeEach(async ({ page }) => {',
      "    await page.goto('/');",
      '  });',
      "  test('b', async ({ page }) => {",
      "    const heading = page.getByRole('heading');",
      "    await expect(heading).toHaveText('A');",
      '  });',
      '});',
      '',
    ],
    after: [
      "import { expect, test } from '@playwright/test';",
      '',
      "test.describe('a', () => {",
      '  test.beforeEach(async ({ page }) => {',
      "    await page.goto('/');",
      '  });',
      '',
      "  test('b', async ({ page }) => {",
      "    const heading = page.getByRole('heading');",
      '',
      "    await expect(heading).toHaveText('A');",
      '  });',
      '});',
      '',
    ],
  };
  const typeTest = {
    before: [
      "import { expectTypeOf, test } from 'vitest';",
      "test('a', () => {",
      '  expectTypeOf(1).toEqualTypeOf<number>();',
      '});',
      "test('b', () => {});",
      '',
    ],
    after: [
      "import { expectTypeOf, test } from 'vitest';",
      '',
      "test('a', () => {",
      '  expectTypeOf(1).toEqualTypeOf<number>();',
      '});',
      '',
      "test('b', () => {});",
      '',
    ],
  };
  const generated = [
    "import { a } from './a.js';",
    'export function f() {',
    '  const list = [a];',
    '  for (const item of list) {',
    '    use(item);',
    '  }',
    '}',
    'export function g() {',
    '  return f();',
    '}',
    '',
  ].join('\n');
  const generatedTest = [
    "import { expect, test } from 'vitest';",
    "test('a', () => {",
    '  const value = 1;',
    '  expect(value).toBe(1);',
    '});',
    "test('b', () => {});",
    '',
  ].join('\n');
  // Generated code is not changed, also not generated tests.
  const generatedFiles = {
    'db.gen.ts': generated,
    'db.gen.spec.ts': generatedTest,
    'db.gen.test-d.ts': generatedTest,
  };
  const files = {
    'code.ts': code,
    'code.spec.ts': spec,
    'e2e.spec.ts': playwright,
    'code.test-d.ts': typeTest,
  };
  const blankLineRule = /padding|newline-after-import/;

  test('only blank lines, which Oxfmt keeps, and no more on a second run', async () => {
    await inFolder(
      {
        ...Object.fromEntries(
          Object.entries(files).map(([name, { before }]) => [
            name,
            before.join('\n'),
          ]),
        ),
        ...generatedFiles,
      },
      async (oxlint, dir) => {
        const names = [...Object.keys(files), ...Object.keys(generatedFiles)];

        expect(found(await oxlint(...names), blankLineRule)).not.toEqual([]);

        await oxlint('--fix', ...names);

        for (const [name, { after }] of Object.entries(files)) {
          expect(await readFile(join(dir, name), 'utf8')).toBe(
            after.join('\n'),
          );
        }

        for (const [name, text] of Object.entries(generatedFiles)) {
          expect(await readFile(join(dir, name), 'utf8')).toBe(text);
        }

        expect(found(await oxlint(...names), blankLineRule)).toEqual([]);

        // Oxfmt keeps the blank lines, and changes nothing else.
        await promisify(execFile)(bin('oxfmt'), Object.keys(files), {
          cwd: dir,
        });
        for (const [name, { after }] of Object.entries(files)) {
          expect(await readFile(join(dir, name), 'utf8')).toBe(
            after.join('\n'),
          );
        }
      },
    );
  });

  test('the fixes in a file with CRLF line endings', async () => {
    await inFolder(
      { 'code.ts': code.before.join('\r\n') },
      async (oxlint, dir) => {
        await oxlint('--fix', 'code.ts');
        const text = await readFile(join(dir, 'code.ts'), 'utf8');

        // newline-after-import adds a `\n`. Oxfmt makes every line ending
        // `\n` anyway. The devmoods rules add the line ending of the file.
        expect(text.replaceAll('\r\n', '\n')).toBe(code.after.join('\n'));
        expect(text.split(/(?<!\r)\n/)).toHaveLength(2);
      },
    );
  });
});
