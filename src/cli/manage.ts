import { createFetch } from '@devmoods/fetch';

import { registerManagementCommand, runManagementCommands } from '../manage.js';
import { readEnv } from '../utils.js';

registerManagementCommand((command) => {
  command('routes').action(async () => {
    const port = readEnv.number('PORT', 3000);
    const appUrl = `http://localhost:${port}`;

    const fetch = createFetch({
      getRootUrl: () => appUrl,
      getRequestId: () => 'routes',
    });

    try {
      const response = await fetch<{
        version: number;
        routes: { method: string; path: string }[];
      }>('/docs');

      for (const route of response.jsonData!.routes) {
        process.stdout.write(
          `${route.method.toLocaleUpperCase().padEnd(5)} ${route.path}\n`,
        );
      }
    } catch (error: any) {
      let message = (error as Error).message;
      if (error instanceof Error && error.message.includes('fetch failed')) {
        message = `Server must be running on ${appUrl} to use the routes command.`;
      }
      console.error(message);
    }
  });
});

await runManagementCommands();
