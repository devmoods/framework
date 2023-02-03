import { Migrator } from '../migrate.js';

test('migrate', async () => {
  const migrate = new Migrator();
  await migrate.init();
});
