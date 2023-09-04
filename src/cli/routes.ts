import { createFetch } from '@devmoods/fetch';

const port = process.env.PORT ?? 3000;

const fetch = createFetch({
  getRootUrl: () => `http://localhost:${port}`,
  getRequestId: () => 'routes',
});

const response = await fetch<{
  version: number;
  routes: { method: string; path: string }[];
}>('/docs');

for (const route of response.jsonData!.routes) {
  process.stdout.write(
    `${route.method.toLocaleUpperCase().padEnd(5)} ${route.path}\n`,
  );
}
