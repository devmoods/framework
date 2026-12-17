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
