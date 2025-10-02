/* c8 ignore start */

import './setupTests.config.js';

// eslint-disable-next-line import/order
import { type TestProject } from 'vitest/node';

import { setupTestTemplate } from './vitest/global.js';

declare module 'vitest' {
  export interface ProvidedContext {
    connectionString: string;
  }
}

// eslint-disable-next-line import/no-default-export
export default async function setup(project: TestProject) {
  const destroy = await setupTestTemplate(project, false);
  return async function teardown() {
    await destroy();
  };
}

/* c8 ignore stop */
