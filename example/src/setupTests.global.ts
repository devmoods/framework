// eslint-disable-next-line import/order
import './config.js';

import { setupTestTemplate } from '@devmoods/postgres/vitest/global';
import { type TestProject } from 'vitest/node';

// eslint-disable-next-line import/no-default-export
export default async function setup(project: TestProject) {
  const destroy = await setupTestTemplate(project);
  return async function teardown() {
    await destroy();
  };
}
