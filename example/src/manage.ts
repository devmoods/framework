import {
  registerDefaultCommands,
  runManagementCommands,
} from '@devmoods/express-extras';

import { createServer } from './api/index.js';

const server = await createServer(false);
registerDefaultCommands(server.app);
await runManagementCommands();
