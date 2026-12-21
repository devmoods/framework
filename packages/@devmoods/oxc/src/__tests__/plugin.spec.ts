// The code to lint has template literals in strings.
/* oxlint-disable no-template-curly-in-string */
import { RuleTester } from 'oxlint/plugins-dev';

import { plugin } from '../plugin.js';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({
  languageOptions: { sourceType: 'module', parserOptions: { lang: 'ts' } },
});

tester.run('sql-raw-literal', plugin.rules['sql-raw-literal'], {
  valid: [
    "sql.raw('NULL')",
    'sql.raw(`DESC`)',
    "sql.raw(descending ? 'DESC' : 'ASC')",
    "sql.raw(a ? 'A' : b ? 'B' : `C`)",
    "sql.raw('ASC' as const)",
    "sql.raw('ASC' satisfies string)",
    // Not sql.raw
    'String.raw`${x}`',
    'other.raw(x)',
    'sql.identifier(name)',
    'sql[raw](x)',
    'raw(x)',
    'sql.raw',
  ],
  invalid: [
    { code: 'sql.raw(direction)', errors: [{ messageId: 'literal' }] },
    { code: 'sql.raw(o.direction)', errors: [{ messageId: 'literal' }] },
    { code: 'sql.raw(`${column} DESC`)', errors: [{ messageId: 'literal' }] },
    { code: "sql.raw('a' + b)", errors: [{ messageId: 'literal' }] },
    { code: "sql.raw(a ? 'DESC' : b)", errors: [{ messageId: 'literal' }] },
    { code: "sql.raw(a ? b : 'ASC')", errors: [{ messageId: 'literal' }] },
    { code: 'sql.raw(1)', errors: [{ messageId: 'literal' }] },
    { code: 'sql.raw(x as string)', errors: [{ messageId: 'literal' }] },
    { code: 'sql.raw(...parts)', errors: [{ messageId: 'literal' }] },
    { code: 'sql.raw()', errors: [{ messageId: 'literal' }] },
    {
      code: 'const q = sql`SELECT 1 ${sql.raw(input)}`;',
      errors: [{ messageId: 'literal', line: 1, column: 25 }],
    },
  ],
});

tester.run('no-config-at-import', plugin.rules['no-config-at-import'], {
  valid: [
    // In a function, it runs on a call.
    "import { config } from '@devmoods/config';\nfunction f() { return config.PORT; }",
    "import { config } from '@devmoods/config';\nconst f = () => config.PORT;",
    "import { config } from '@devmoods/config';\nconst f = make(() => config.PORT);",
    "import { config } from '@devmoods/config';\nconst f = function () { return config.PORT; };",
    "import { config } from '@devmoods/config';\nfunction f(port = config.PORT) { return port; }",
    "import { config } from '@devmoods/config';\nclass A { method() { return config.PORT; } }",
    "import { config } from '@devmoods/config';\nclass A { port = config.PORT; }",
    "import { config } from '@devmoods/config';\nclass A { accessor port = config.PORT; }",
    "import { config } from '@devmoods/config';\nconst o = { get port() { return config.PORT; } };",
    // Not a read.
    "import { config } from '@devmoods/config';\nexport { config };",
    "import { config } from '@devmoods/config';\ntype Config = typeof config;",
    "import { type config } from '@devmoods/config';\ntype Config = typeof config;",
    "import type { config } from '@devmoods/config';\ntype Config = typeof config;",
    // Not the config.
    "import { config } from './config.js';\nconst port = config.PORT;",
    "import { loadConfig } from '@devmoods/config';\nconst config = { PORT: 1 };\nconst port = config.PORT;",
    "import { define } from '@devmoods/config';\nconst port = define.PORT;",
    "import * as c from '@devmoods/config';\nconst port = c.PORT;",
    // Another `config` in the function.
    "import { config } from '@devmoods/config';\nfunction f(config) { return config.PORT; }",
  ],
  invalid: [
    {
      code: "import { config } from '@devmoods/config';\nconst port = config.PORT;",
      errors: [
        {
          messageId: 'atImport',
          data: { name: 'config' },
          line: 2,
          column: 13,
        },
      ],
    },
    {
      code: "import { config as c } from '@devmoods/config';\nconst port = c.PORT;",
      errors: [{ messageId: 'atImport', data: { name: 'c' } }],
    },
    {
      code: "import { config } from '@devmoods/config';\nconst { PORT } = config;",
      errors: [{ messageId: 'atImport' }],
    },
    {
      code: "import { config } from '@devmoods/config';\nsetup(config);",
      errors: [{ messageId: 'atImport' }],
    },
    {
      code: "import { config } from '@devmoods/config';\nif (config.DEBUG) {}",
      errors: [{ messageId: 'atImport' }],
    },
    {
      code: "import { config } from '@devmoods/config';\nexport const port = config.PORT as number;",
      errors: [{ messageId: 'atImport' }],
    },
    {
      code: "import { config } from '@devmoods/config';\nclass A { static port = config.PORT; }",
      errors: [{ messageId: 'atImport' }],
    },
    {
      code: "import { config } from '@devmoods/config';\nclass A { static { use(config.PORT); } }",
      errors: [{ messageId: 'atImport' }],
    },
    {
      code: "import { config } from '@devmoods/config';\nclass A extends make(config.PORT) {}",
      errors: [{ messageId: 'atImport' }],
    },
    {
      code: "import { config } from '@devmoods/config';\nclass A { [config.KEY] = 1; }",
      errors: [{ messageId: 'atImport' }],
    },
    {
      code: "import { config } from '@devmoods/config';\nconst f = (() => config.PORT)();\nconst g = config.HOST;",
      errors: [
        { messageId: 'atImport', line: 2 },
        { messageId: 'atImport', line: 3 },
      ],
    },
  ],
});

/** The lines of a file, with `\n` line endings. */
const lines = (...text: string[]) => text.join('\n');
const blankLine = { messageId: 'blankLine' };

tester.run(
  'padding-between-functions',
  plugin.rules['padding-between-functions'],
  {
    valid: [
      lines('function a() {', '}', '', 'function b() {', '}'),
      // Functions on one line each stay together.
      lines('function a() {}', 'function b() {}'),
      lines('const a = () => 1;', 'const b = () => 2;'),
      lines('class A {', '  a() {}', '  b() {}', '}'),
      // The blank line can be before or after a comment.
      lines('function a() {', '}', '', '// b', 'function b() {', '}'),
      lines('function a() {', '}', '// b', '', 'function b() {', '}'),
      // Overloads stay together.
      lines(
        'function f(a: string): string;',
        'function f(a: number): number;',
        'function f(a: unknown) {',
        '  return a;',
        '}',
      ),
      lines(
        'export function f(a: string): string;',
        'export function f(a: unknown) {',
        '  return a;',
        '}',
      ),
      lines(
        'class A {',
        '  f(a: string): string;',
        '  f(a: unknown) {',
        '    return a;',
        '  }',
        '',
        '  static #g(a: string): string;',
        '  static #g(a: unknown) {',
        '    return a;',
        '  }',
        '',
        "  'h'(a: string): string;",
        "  'h'(a: unknown) {",
        '    return a;',
        '  }',
        '}',
      ),
      // A getter and its setter stay together.
      lines(
        'class A {',
        '  get a() {',
        '    return 1;',
        '  }',
        '  set a(value) {',
        '    use(value);',
        '  }',
        '}',
      ),
      // Not two functions.
      lines('const a = 1;', 'function b() {', '}'),
      lines('function b() {', '}', 'b();'),
      lines('const a = make(() => {', '});', 'const b = () => {', '};'),
      lines('const a = () => {', '  },', '  b = () => {', '  };', 'f();'),
      lines(
        'const a = () => {},',
        '  b = () => {};',
        'const c = () => {',
        '};',
      ),
      lines('class A {', '  a = 1;', '  b() {', '  }', '}'),
      lines('class A {', '  a;', '  b() {', '  }', '}'),
      lines(
        'class A {',
        '  [Symbol.iterator](a: string): void;',
        '  [Symbol.iterator](a: unknown) {',
        '  }',
        '}',
      ),
      lines('class A {', '  static {}', '  b() {', '  }', '}'),
      // Methods in an object are not checked.
      lines('const o = {', '  a() {', '  },', '  b() {', '  },', '};'),
    ],
    invalid: [
      {
        code: lines('function a() {', '}', 'function b() {', '}'),
        output: lines('function a() {', '}', '', 'function b() {', '}'),
        errors: [{ ...blankLine, line: 3 }],
      },
      {
        // One of them has more than one line.
        code: lines('function a() {}', 'function b() {', '}'),
        output: lines('function a() {}', '', 'function b() {', '}'),
        errors: [blankLine],
      },
      {
        code: lines('const a = () => {', '};', 'export function b() {}'),
        output: lines('const a = () => {', '};', '', 'export function b() {}'),
        errors: [blankLine],
      },
      {
        code: lines(
          'export const a = function () {',
          '};',
          'export default function () {}',
        ),
        output: lines(
          'export const a = function () {',
          '};',
          '',
          'export default function () {}',
        ),
        errors: [blankLine],
      },
      {
        code: lines('function a() {', '}', 'export default () => {};'),
        output: lines('function a() {', '}', '', 'export default () => {};'),
        errors: [blankLine],
      },
      {
        code: lines(
          'const a = (() => {',
          '}) as F;',
          'const b = (() => {}) satisfies F;',
          'const c = (() => {})!;',
        ),
        output: lines(
          'const a = (() => {',
          '}) as F;',
          '',
          'const b = (() => {}) satisfies F;',
          'const c = (() => {})!;',
        ),
        errors: [{ ...blankLine, line: 3 }],
      },
      {
        // The overloads of another function.
        code: lines('function a() {', '}', 'function b(): void;'),
        output: lines('function a() {', '}', '', 'function b(): void;'),
        errors: [blankLine],
      },
      {
        code: lines(
          'declare function a(',
          '  a: string,',
          '): void;',
          'declare function b(): void;',
        ),
        output: lines(
          'declare function a(',
          '  a: string,',
          '): void;',
          '',
          'declare function b(): void;',
        ),
        errors: [blankLine],
      },
      {
        // Three in a row, all fixed at once.
        code: lines(
          'function a() {',
          '}',
          'function b() {',
          '}',
          'function c() {',
          '}',
        ),
        output: lines(
          'function a() {',
          '}',
          '',
          'function b() {',
          '}',
          '',
          'function c() {',
          '}',
        ),
        errors: [
          { ...blankLine, line: 3 },
          { ...blankLine, line: 5 },
        ],
      },
      {
        code: lines(
          'abstract class A {',
          '  a() {',
          '  }',
          '  static a() {',
          '  }',
          '  #b = () => {',
          '  };',
          '  abstract c(): void;',
          '  accessor d = function () {',
          '  };',
          '  abstract e: () => void;',
          '}',
        ),
        output: lines(
          'abstract class A {',
          '  a() {',
          '  }',
          '',
          '  static a() {',
          '  }',
          '',
          '  #b = () => {',
          '  };',
          '',
          '  abstract c(): void;',
          '',
          '  accessor d = function () {',
          '  };',
          '  abstract e: () => void;',
          '}',
        ),
        errors: [
          { ...blankLine, line: 4 },
          { ...blankLine, line: 6 },
          { ...blankLine, line: 8 },
          { ...blankLine, line: 9 },
        ],
      },
      {
        // In a function, a block, a case, a static block and a namespace.
        code: lines(
          'function f() {',
          '  const a = () => {',
          '  };',
          '  function b() {}',
          '  if (x) {',
          '    function c() {}',
          '    function d() {',
          '    }',
          '  }',
          '  switch (x) {',
          '    case 1:',
          '      function e() {}',
          '      function f() {',
          '      }',
          '  }',
          '}',
          'class A {',
          '  static {',
          '    function g() {}',
          '    function h() {',
          '    }',
          '  }',
          '}',
          'namespace N {',
          '  function i() {}',
          '  function j() {',
          '  }',
          '}',
        ),
        output: lines(
          'function f() {',
          '  const a = () => {',
          '  };',
          '',
          '  function b() {}',
          '  if (x) {',
          '    function c() {}',
          '',
          '    function d() {',
          '    }',
          '  }',
          '  switch (x) {',
          '    case 1:',
          '      function e() {}',
          '',
          '      function f() {',
          '      }',
          '  }',
          '}',
          'class A {',
          '  static {',
          '    function g() {}',
          '',
          '    function h() {',
          '    }',
          '  }',
          '}',
          'namespace N {',
          '  function i() {}',
          '',
          '  function j() {',
          '  }',
          '}',
        ),
        errors: [
          { ...blankLine, line: 4 },
          { ...blankLine, line: 7 },
          { ...blankLine, line: 13 },
          { ...blankLine, line: 20 },
          { ...blankLine, line: 26 },
        ],
      },
      {
        // A comment above the next function stays with it.
        code: lines(
          'function a() {',
          '}',
          '// About b',
          '/** b */',
          'function b() {}',
        ),
        output: lines(
          'function a() {',
          '}',
          '',
          '// About b',
          '/** b */',
          'function b() {}',
        ),
        errors: [blankLine],
      },
      {
        // A comment at the end of the line stays there.
        code: lines(
          'function a() {',
          '} // a',
          'function b() {}',
          '',
          'function c() {',
          '} /* c',
          '  */ /* c */',
          'function d() {}',
        ),
        output: lines(
          'function a() {',
          '} // a',
          '',
          'function b() {}',
          '',
          'function c() {',
          '} /* c',
          '  */ /* c */',
          '',
          'function d() {}',
        ),
        errors: [blankLine, blankLine],
      },
      {
        // A blank line in a comment is not a blank line.
        code: lines(
          'function a() {',
          '}',
          '/* a',
          '',
          '   b */',
          'function b() {}',
        ),
        output: lines(
          'function a() {',
          '}',
          '',
          '/* a',
          '',
          '   b */',
          'function b() {}',
        ),
        errors: [blankLine],
      },
      {
        // The line ending of the file.
        code: 'function a() {\r\n}\r\nfunction b() {}\r\n',
        output: 'function a() {\r\n}\r\n\r\nfunction b() {}\r\n',
        errors: [blankLine],
      },
      {
        code: 'function a() {\r}\rfunction b() {}\r',
        output: 'function a() {\r}\r\rfunction b() {}\r',
        errors: [blankLine],
      },
      {
        // Spaces at the end of the line stay, the new line is empty.
        code: lines('function a() {', '}  ', 'function b() {}'),
        output: lines('function a() {', '}  ', '', 'function b() {}'),
        errors: [blankLine],
      },
      {
        // The text in a template is not changed.
        code: lines(
          "'use client';",
          'const a = () => `',
          'function x() {}',
          '`;',
          'const b = () => {',
          '};',
        ),
        output: lines(
          "'use client';",
          'const a = () => `',
          'function x() {}',
          '`;',
          '',
          'const b = () => {',
          '};',
        ),
        errors: [{ ...blankLine, line: 5 }],
      },
      {
        // On one line: Oxfmt splits it, so no fix.
        code: lines('function a() {', '} function b() {}'),
        output: null,
        errors: [blankLine],
      },
      {
        code: lines('function a() {', '} /* a */ function b() {}'),
        output: null,
        errors: [blankLine],
      },
    ],
  },
);

tester.run('padding-before-loops', plugin.rules['padding-before-loops'], {
  valid: [
    lines('const a = [];', '', 'for (const x of a) {}'),
    lines('let i = 0;', '// Count', '', 'while (i < 3) i++;'),
    lines('const a = [];', 'use(a);', 'for (const x of a) {}'),
    lines('for (let i = 0; i < 3; i++) {}', 'for (;;) {}'),
    lines('const a = 1;', 'if (a) {}'),
    lines('function f() {}', 'for (;;) {}'),
  ],
  invalid: [
    {
      code: lines('const a = [];', 'let b = 0;', 'for (const x of a) {}'),
      output: lines('const a = [];', 'let b = 0;', '', 'for (const x of a) {}'),
      errors: [{ ...blankLine, line: 3 }],
    },
    {
      code: lines(
        'function f() {',
        '  var a = {};',
        '  for (const k in a) {}',
        '  let i = 0;',
        '  while (i < 3) i++;',
        '  let j = 0;',
        '  do j++; while (j < 3);',
        '  const n = 3;',
        '  outer: inner: for (let k = 0; k < n; k++) {}',
        '}',
      ),
      output: lines(
        'function f() {',
        '  var a = {};',
        '',
        '  for (const k in a) {}',
        '  let i = 0;',
        '',
        '  while (i < 3) i++;',
        '  let j = 0;',
        '',
        '  do j++; while (j < 3);',
        '  const n = 3;',
        '',
        '  outer: inner: for (let k = 0; k < n; k++) {}',
        '}',
      ),
      errors: [blankLine, blankLine, blankLine, blankLine],
    },
    {
      code: lines(
        'export const a = [1];',
        '// Each one',
        'for (const x of a) {}',
      ),
      output: lines(
        'export const a = [1];',
        '',
        '// Each one',
        'for (const x of a) {}',
      ),
      errors: [blankLine],
    },
    {
      code: 'const a = [];\r\nfor (const x of a) {}',
      output: 'const a = [];\r\n\r\nfor (const x of a) {}',
      errors: [blankLine],
    },
    {
      code: 'const a = []; for (const x of a) {}',
      output: null,
      errors: [blankLine],
    },
  ],
});
