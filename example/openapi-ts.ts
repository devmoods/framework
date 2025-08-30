import { resolve } from 'node:path';

import { createClient } from '@hey-api/openapi-ts';

const openApiFile = resolve('./openapi.json');

createClient({
  input: {
    path: openApiFile,
  },
  output: {
    format: 'prettier',
    path: 'src/types/api-gen',
    lint: 'eslint',
    tsConfigPath: resolve('./tsconfig.json'),
  },
  plugins: [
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
