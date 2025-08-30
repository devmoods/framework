import { join } from 'node:path';

import { createClient } from '@hey-api/openapi-ts';

const openApiFile = join(import.meta.dirname, './openapi.json');

createClient({
  input: {
    path: openApiFile,
  },
  output: {
    format: 'prettier',
    path: 'src/types/api-gen',
    lint: 'eslint',
    tsConfigPath: join(import.meta.dirname, './tsconfig.json'),
  },
  plugins: [
    // { name: '@hey-api/client-fetch' },
    {
      enums: 'javascript',
      name: '@hey-api/typescript',
    },
    {
      asClass: true,
      classStructure: 'off',
      classNameBuilder: (name) => `${name}Service`,
      name: '@hey-api/sdk',
    },
  ],
}).catch((error) => console.error(error));
