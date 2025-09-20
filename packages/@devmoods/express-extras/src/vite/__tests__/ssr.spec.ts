import { createSsrMiddleware } from '../ssr.js';

test.each([true, false])('createSsrMiddleware', async (useDevServer) => {
  const middleware = await createSsrMiddleware({
    root: process.cwd(),
    getInitialData: async () => ({}),
    useDevServer,
  });

  expect(middleware).toBeDefined();
});
