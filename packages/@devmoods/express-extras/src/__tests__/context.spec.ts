import {
  ANONYMOUS_SESSION_KEY,
  requestContext,
  setRequestContext,
  useAnonymousSession,
  useRequestCounter,
  useRequestId,
  withRequestContext,
} from '../context.js';
import { createRouter } from '../router.js';
import { createTestClient } from '../vitest/testClient.js';

test('withRequestContext preserves an incoming request ID', async () => {
  const app = createRouter();
  app.use(withRequestContext());
  app.get('/', (_req, res) => res.json({ requestId: useRequestId() }));

  await using client = await createTestClient(app);
  const response = await client.get('/', {
    headers: { 'X-Request-ID': 'caller-id' },
  });

  expect(await response.json()).toEqual({ requestId: 'caller-id' });
});

test('useRequestCounter', () => {
  requestContext.run(new Map(), () => {
    let counter = useRequestCounter('numQueries');

    expect(counter.value).toEqual(0);

    counter.increase();
    counter.increase();

    counter = useRequestCounter('numQueries');

    expect(counter.value).toEqual(2);
  });
});

test('useRequestId', () => {
  requestContext.run(new Map(), () => {
    setRequestContext('requestId', '123');

    expect(useRequestId()).toEqual('123');
  });
});

test('useAnonymousSession', () => {
  requestContext.run(new Map(), () => {
    setRequestContext(ANONYMOUS_SESSION_KEY, '123');

    expect(useAnonymousSession()).toEqual('123');
  });
});
