import * as http from 'node:http';
import { type AddressInfo } from 'node:net';

import { overrideConfig } from '@devmoods/config';
import { createFetch, delay } from '@devmoods/fetch';

import {
  createExpressServer,
  DEFAULT_TRUST_PROXY,
  impress,
  stoppable,
} from '../listen.js';
import { createLoggerFactory, getLogger } from '../logger.js';
import { createRouter } from '../router.js';
import { createTestClient } from '../vitest/testClient.js';

async function terminateAfterReadinessDelay(app: ReturnType<typeof impress>) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const terminating = app.terminate();
    await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    await terminating;
  } finally {
    vi.useRealTimers();
  }
}

test('impress()', async () => {
  const app = impress();
  await app.start();
  await app.stop();

  expect(app.trustProxy).toEqual(DEFAULT_TRUST_PROXY);
});

describe('req.ip with the default trust proxy', () => {
  // A public proxy, like a Cloudflare edge
  const edge = '162.158.1.1';
  let app: ReturnType<typeof impress>;
  let trustsEdge: ReturnType<typeof impress>;
  let sigtermListeners = 0;
  let sigintListeners = 0;

  beforeAll(async () => {
    sigtermListeners = process.listenerCount('SIGTERM');
    sigintListeners = process.listenerCount('SIGINT');
    app = impress();
    trustsEdge = impress({
      trustProxy: `${DEFAULT_TRUST_PROXY}, 162.158.0.0/15`,
    });
    for (const a of [app, trustsEdge]) {
      a.get('/ip', (req, res) => {
        res.json({ ip: req.ip, secure: req.secure });
      });
    }
    await app.start();
  });

  afterAll(async () => {
    await app.stop();

    // Never started, since only its handler is used, so it added no signal
    // handlers.
    await expect(trustsEdge.stop()).rejects.toThrow('Server is not running');
    expect(process.listenerCount('SIGTERM')).toEqual(sigtermListeners);
    expect(process.listenerCount('SIGINT')).toEqual(sigintListeners);
  });

  /**
   * Sends a request to `target`. `peer` is the address the app sees on the
   * socket, as if that proxy connected to it.
   */
  async function request({
    target = app,
    peer,
    headers = {},
  }: {
    target?: typeof app;
    peer?: string;
    headers?: Record<string, string>;
  }) {
    const server = http.createServer(target);
    if (peer) {
      server.on('connection', (socket) => {
        Object.defineProperty(socket, 'remoteAddress', { value: peer });
      });
    }
    // Listen on the address we fetch. On macOS, a server on :: can get a
    // port that another program has on 127.0.0.1, and the request goes there.
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const response = await fetch(`http://127.0.0.1:${port}/ip`, {
        headers,
      });
      return (await response.json()) as { ip: string; secure: boolean };
    } finally {
      server.close();
    }
  }

  async function ipFor(forwardedFor?: string) {
    const headers: Record<string, string> = forwardedFor
      ? { 'x-forwarded-for': forwardedFor }
      : {};
    const { ip } = await request({ headers });
    return ip;
  }

  test('no proxy', async () => {
    expect(await ipFor()).toMatch(/127\.0\.0\.1|::1/);
  });

  // Cloudflare appends the client to X-Forwarded-For, and nginx appends
  // $remote_addr, which the realip module sets from CF-Connecting-IP
  test('Cloudflare -> nginx', async () => {
    expect(await ipFor('6.6.6.6, 1.2.3.4, 1.2.3.4')).toEqual('1.2.3.4');
  });

  // Here nginx sees the load balancer's private address, not Cloudflare's
  test('Cloudflare -> load balancer -> nginx', async () => {
    expect(await ipFor('6.6.6.6, 1.2.3.4, 10.0.0.2')).toEqual('1.2.3.4');
  });

  test('a fake private address does not help', async () => {
    expect(await ipFor('10.0.0.9, 1.2.3.4, 10.0.0.2')).toEqual('1.2.3.4');
  });

  // Without the realip module, nginx appends the Cloudflare edge
  test('Cloudflare -> nginx without realip', async () => {
    const headers = { 'x-forwarded-for': `6.6.6.6, 1.2.3.4, ${edge}` };

    expect((await request({ headers })).ip).toEqual(edge);
    expect((await request({ target: trustsEdge, headers })).ip).toEqual(
      '1.2.3.4',
    );
  });

  // A public proxy that ends TLS and connects straight to the app
  test('public proxy -> app', async () => {
    const headers = {
      'x-forwarded-for': '6.6.6.6, 1.2.3.4',
      'x-forwarded-proto': 'https',
    };

    expect(await request({ peer: edge, headers })).toEqual({
      ip: edge,
      secure: false,
    });
    expect(await request({ target: trustsEdge, peer: edge, headers })).toEqual({
      ip: '1.2.3.4',
      secure: true,
    });
  });
});

test.each([true, false])('impress() options', async (trustProxy) => {
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    return code as never;
  });

  const onStart = vi.fn();
  const beforeShutdown = vi.fn();
  const onShutdown = vi.fn();
  const afterShutdown = vi.fn();
  const healthCheck = vi.fn();

  const app = impress({
    trustProxy,
    onStart,
    beforeShutdown,
    onShutdown,
    afterShutdown,
    healthCheck,
  });

  await using client = await createTestClient(app);

  await app.start();
  await client.get('/health');
  await terminateAfterReadinessDelay(app);

  expect(onStart).toHaveBeenCalled();
  expect(beforeShutdown).toHaveBeenCalled();
  expect(onShutdown).toHaveBeenCalled();
  expect(afterShutdown).toHaveBeenCalled();
  expect(healthCheck).toHaveBeenCalled();

  expect(app.trustProxy).toEqual(trustProxy);
});

test('createExpressServer', async () => {
  let i = 0;
  const healthCheck = vi.fn().mockImplementation(() => {
    if (i++ > 3) {
      throw new Error();
    }
  });
  const onShutdown = vi.fn();

  const app = createRouter();
  const server = createExpressServer(app, { onShutdown, healthCheck });
  await server.start();

  // Not 127.0.0.1: the server listens on ::, and on macOS another program
  // can have the same port on 127.0.0.1.
  let response = await fetch(`http://localhost:${server.port}/health`);

  expect(response.status).toEqual(200);
  expect(await response.json()).toMatchObject({
    status: 'ok',
  });

  response = await fetch(`http://localhost:${server.port}/health?type=live`);

  expect(response.status).toEqual(200);
  expect(await response.json()).toMatchObject({
    status: 'ok',
    type: 'live',
  });

  response = await fetch(`http://localhost:${server.port}/health/live`);

  expect(response.status).toEqual(200);
  expect(await response.json()).toMatchObject({
    status: 'ok',
    type: 'live',
  });

  response = await fetch(`http://localhost:${server.port}/health?type=ready`);

  expect(response.status).toEqual(200);
  expect(await response.json()).toMatchObject({
    status: 'ok',
    type: 'ready',
  });

  response = await fetch(`http://localhost:${server.port}/health?type=unknown`);

  expect(response.status).toEqual(400);

  response = await fetch(`http://localhost:${server.port}/health`);

  expect(response.status).toEqual(503);
  expect(await response.json()).toMatchObject({
    status: 'error',
  });

  expect(healthCheck).toHaveBeenCalled();

  await server.stop();
});

describe('signal handlers', () => {
  let sigtermListeners = 0;
  let sigintListeners = 0;

  beforeEach(() => {
    sigtermListeners = process.listenerCount('SIGTERM');
    sigintListeners = process.listenerCount('SIGINT');
  });

  function expectAdded(count: number) {
    expect(process.listenerCount('SIGTERM')).toEqual(sigtermListeners + count);
    expect(process.listenerCount('SIGINT')).toEqual(sigintListeners + count);
  }

  test('are not added when the app is only created', () => {
    impress();
    createExpressServer(createRouter());

    expectAdded(0);
  });

  test('are added by start() and removed by stop()', async () => {
    const server = createExpressServer(createRouter());

    await server.start();
    expectAdded(1);

    await server.stop();
    expectAdded(0);

    // A restart adds them again
    await server.start();
    expectAdded(1);

    await server.stop();
    expectAdded(0);
  });

  test('are added once when start() is called twice', async () => {
    const onStart = vi.fn();
    const server = createExpressServer(createRouter(), { onStart });

    await server.start();

    // The server already listens, so this start() fails. It must not remove
    // the handlers of the first one.
    await expect(server.start()).rejects.toMatchObject({
      code: 'ERR_SERVER_ALREADY_LISTEN',
    });
    expect(onStart).toHaveBeenCalledTimes(2);

    expectAdded(1);

    await server.stop();
    expectAdded(0);
  });

  test('are added before onStart()', async () => {
    const onStart = vi.fn(() => expectAdded(1));
    const server = createExpressServer(createRouter(), { onStart });

    await server.start();

    expect(onStart).toHaveBeenCalledOnce();

    await server.stop();
    expectAdded(0);
  });

  test('are removed when start() fails', async () => {
    const server = createExpressServer(createRouter(), {
      onStart() {
        throw new Error('onStart failed');
      },
    });

    await expect(server.start()).rejects.toThrow('onStart failed');

    expectAdded(0);
  });

  test('a signal during onStart() shuts down', async () => {
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      return code as never;
    });

    const afterShutdown = vi.fn();
    const server = createExpressServer(createRouter(), {
      afterShutdown,
      async onStart() {
        // Typed as returning void, but the listener is async.
        const onSignal = process.listeners('SIGTERM').at(-1)! as (
          signal: string,
        ) => Promise<void>;
        await onSignal('SIGTERM');
        throw new Error('onStart failed');
      },
    });

    await expect(server.start()).rejects.toThrow('onStart failed');
    expect(afterShutdown).toHaveBeenCalledOnce();
    expect(process.exit).toHaveBeenCalledWith(0);

    expectAdded(0);
  });
});

test('createExpressServer preserves signal handlers during shutdown', async () => {
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    return code as never;
  });

  const sigtermListeners = process.listenerCount('SIGTERM');
  const sigintListeners = process.listenerCount('SIGINT');
  const beforeShutdown = vi.fn(async () => {
    expect(process.listenerCount('SIGTERM')).toEqual(sigtermListeners + 1);
    expect(process.listenerCount('SIGINT')).toEqual(sigintListeners + 1);

    await server.terminate();

    expect(process.listenerCount('SIGTERM')).toEqual(sigtermListeners + 1);
    expect(process.listenerCount('SIGINT')).toEqual(sigintListeners + 1);
  });
  const server = createExpressServer(createRouter(), { beforeShutdown });

  await server.start();
  await terminateAfterReadinessDelay(server);

  expect(beforeShutdown).toHaveBeenCalledOnce();
  expect(process.exit).toHaveBeenCalledWith(0);
  expect(process.listenerCount('SIGTERM')).toEqual(sigtermListeners);
  expect(process.listenerCount('SIGINT')).toEqual(sigintListeners);
});

describe('the wait for the load balancer at shutdown', () => {
  /** How long a signal waits before it calls `beforeShutdown()`. */
  async function measureWait(nodeEnv: string | undefined) {
    vi.spyOn(process, 'exit').mockImplementation((code) => code as never);
    const resetConfig = overrideConfig({
      NODE_ENV: nodeEnv,
      READINESS_PERIOD_MS: 500,
    });
    let waited: number | undefined;
    const server = createExpressServer(createRouter(), {
      beforeShutdown() {
        waited = Date.now() - signalledAt;
      },
    });

    await server.start();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const signalledAt = Date.now();

    try {
      const terminating = server.terminate();
      await vi.advanceTimersByTimeAsync(5000);
      vi.useRealTimers();
      await terminating;
    } finally {
      vi.useRealTimers();
      resetConfig();
    }

    expect(process.exit).toHaveBeenCalledWith(0);

    return waited;
  }

  test.each(['production', 'test', '', undefined])(
    'is READINESS_PERIOD_MS and one second with NODE_ENV=%s',
    async (nodeEnv) => {
      expect(await measureWait(nodeEnv)).toEqual(1500);
    },
  );

  test('is skipped in development', async () => {
    expect(await measureWait('development')).toBeLessThan(10);
  });
});

test('createExpressServer exits cleanly on a signal before it listens', async () => {
  vi.spyOn(process, 'exit').mockImplementation((code) => {
    return code as never;
  });

  const beforeShutdown = vi.fn();
  const onShutdown = vi.fn();
  const afterShutdown = vi.fn();
  const server = createExpressServer(createRouter(), {
    beforeShutdown,
    onShutdown,
    afterShutdown,
  });

  await server.terminate();

  expect(beforeShutdown).not.toHaveBeenCalled();
  expect(onShutdown).not.toHaveBeenCalled();
  expect(afterShutdown).toHaveBeenCalledOnce();
  expect(process.exit).toHaveBeenCalledWith(0);
});

test('stoppable.close', async () => {
  const server = http.createServer((req, res) =>
    res.setHeader('content-type', 'text/plain').end('hello'),
  );
  const ctl = stoppable(server);
  const listeningListeners = server.listenerCount('listening');
  const errorListeners = server.listenerCount('error');

  await ctl.start();

  expect(server.listenerCount('listening')).toEqual(listeningListeners);
  expect(server.listenerCount('error')).toEqual(errorListeners);

  const port = ctl.port;

  const response = await fetch(`http://localhost:${port}`);

  await expect(response).toMatchResponse(200, 'hello');

  // Make sure we can call .close() on the internal server although we most often shouldn't
  server.close();

  await expect(fetch(`http://localhost:${port}`)).rejects.toThrow();
});

test('stoppable.start rejects when the port is occupied', async () => {
  const occupiedServer = http.createServer();
  await new Promise<void>((resolve) => occupiedServer.listen(0, resolve));

  try {
    const address = occupiedServer.address();

    expect(address).not.toBeNull();
    expect(typeof address).not.toEqual('string');

    const server = http.createServer();
    const ctl = stoppable(server);
    const listeningListeners = server.listenerCount('listening');
    const errorListeners = server.listenerCount('error');

    await expect(
      ctl.start((address as AddressInfo).port),
    ).rejects.toMatchObject({
      code: 'EADDRINUSE',
    });
    expect(server.listenerCount('listening')).toEqual(listeningListeners);
    expect(server.listenerCount('error')).toEqual(errorListeners);
  } finally {
    await new Promise<void>((resolve, reject) =>
      occupiedServer.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('stoppable.start rejects invalid ports', async () => {
  const server = http.createServer();
  const ctl = stoppable(server);
  const listeningListeners = server.listenerCount('listening');
  const errorListeners = server.listenerCount('error');

  await expect(ctl.start(-1)).rejects.toBeInstanceOf(RangeError);
  expect(server.listenerCount('listening')).toEqual(listeningListeners);
  expect(server.listenerCount('error')).toEqual(errorListeners);
});

test('stoppable.stop()', async () => {
  const onRequestHeadersReceived = vi.fn();

  const server = http.createServer((req, res) => {
    onRequestHeadersReceived(req.headers);
    setTimeout(
      () => res.setHeader('content-type', 'text/plain').end('hello'),
      200,
    );
  });

  const ctl = stoppable(server);

  await ctl.start();
  const port = ctl.port;

  const response = await fetch(`http://localhost:${port}`);

  expect(ctl.inspect()).toEqual({ sockets: 1, requests: 0 });
  await expect(response).toMatchResponse(200, 'hello');
  expect(onRequestHeadersReceived).toHaveBeenCalledWith(
    expect.objectContaining({ connection: 'keep-alive' }),
  );

  const gracefully = await ctl.stop();

  await expect(fetch(`http://localhost:${port}`)).rejects.toThrow();

  expect(gracefully).toEqual(true);
  expect(ctl.inspect()).toEqual({ sockets: 0, requests: 0 });
});

test('stoppable stop error', async () => {
  const onRequestHeadersReceived = vi.fn();

  const server = http.createServer((req, res) => {
    onRequestHeadersReceived(req.headers);
    setTimeout(() => res.end('hello'), 200);
  });

  /* c8 ignore next 5 */
  const ctl = stoppable(server);

  server.listen(0);
  // @ts-expect-error issues with mock
  vi.spyOn(server, 'close').mockImplementation((callback) => {
    callback?.(new Error('Failed to close'));
  });

  await expect(ctl.stop()).rejects.toThrow();
});

test('stoppable no pending', async () => {
  const server = http.createServer((req, res) => {
    setTimeout(() => res.end('hello'), 500);
  });
  const ctl = stoppable(server, 1000);

  await ctl.start();
  const port = ctl.port;

  await Promise.all([
    fetch(`http://localhost:${port}`),
    delay(100).then(() => ctl.stop()),
    fetch(`http://localhost:${port}`),
  ]);
});

test('stoppable kill ongoing requests', async () => {
  const server = http.createServer((req, res) => {
    setTimeout(() => res.end('hello'), 500);
  });

  const ctl = stoppable(server, 10);

  await ctl.start();
  const port = ctl.port;

  const [, gracefully] = await Promise.allSettled([
    fetch(`http://localhost:${port}`),
    delay(100).then(() => ctl.stop()),
    fetch(`http://localhost:${port}`),
  ]);

  expect(gracefully.status).toEqual('fulfilled');
  expect((gracefully as PromiseFulfilledResult<boolean>).value).toEqual(false);
});

test.each(['/health', '/health/live', '/health/ready'])(
  'a probe of %s sets no cookie and logs only the response at info',
  async (path) => {
    const logger = getLogger('http');
    const info = vi.spyOn(logger, 'info');
    const debug = vi.spyOn(logger, 'debug');

    const app = impress();
    await using client = await createTestClient(app);

    const logs = createLoggerFactory({ level: 'debug', outputs: [] });
    const response = await logs.run(() => client.get(path));

    expect(response.status).toEqual(200);
    expect(await response.json()).toMatchObject({ status: 'ok' });
    expect(response.headers.get('set-cookie')).toBeNull();
    // Still the security headers
    expect(response.headers.get('x-content-type-options')).toEqual('nosniff');

    const lines = (spy: typeof info, message: string) =>
      spy.mock.calls.filter(([m]) => m === message);

    expect(lines(info, 'http request')).toHaveLength(0);
    expect(lines(debug, 'http request')).toEqual([
      ['http request', expect.objectContaining({ path })],
    ]);
    expect(lines(info, 'http response')).toEqual([
      ['http response', expect.objectContaining({ path, status: 200 })],
    ]);

    info.mockRestore();
    debug.mockRestore();
  },
);

test('stoppable.express', async () => {
  const app = createRouter();

  const server = createExpressServer(app);
  await server.start();

  const fetch = createFetch({
    getRootUrl: () => `http://localhost:${server.port}`,
  });

  const response = await fetch('/health');

  expect(response.jsonData).toMatchObject({ status: 'ok' });

  await server.stop();

  await expect(fetch('/health')).rejects.toThrow();
});

test('graceful shutdown', async () => {
  const gracePeriodMs = 250;
  const app = createRouter();

  app.get('/short', (req, res) => {
    setTimeout(() => res.end('hello'), 1000 + gracePeriodMs / 2);
  });

  app.get('/long', (req, res) => {
    setTimeout(() => res.end('hello'), 1000 + gracePeriodMs * 2);
  });

  vi.spyOn(process, 'exit').mockImplementation((code) => {
    throw new Error(`process.exit(${code})`);
  });

  const server = createExpressServer(app, { gracePeriodMs });
  await server.start();

  const fetch = createFetch({
    getRootUrl: () => `http://localhost:${server.port}`,
  });

  const response = await fetch('/health');

  expect(response.jsonData).toMatchObject({ status: 'ok' });

  await expect(
    Promise.allSettled([
      fetch('/short'),
      fetch('/long'),
      server.terminate(),
      delay(10).then(() => server.terminate()),
      fetch('/health/live'),
      fetch('/health/ready'),
    ]).then((results) => results.map((result) => result.status)),
  ).resolves.toEqual([
    'fulfilled', // Finishes in time
    'rejected', // Killed after grace period
    'rejected', // process.exit(1)
    'fulfilled', // Already terminating
    'fulfilled', // Liveness check success during shutdown
    'rejected', // Failed readiness check
  ]);

  await expect(fetch('/health/live')).rejects.toThrow();
  await expect(fetch('/health/ready')).rejects.toThrow();
});

test('stoppable.inspect() with inflight request', async () => {
  const server = http.createServer((req, res) => {
    setTimeout(() => res.end('hello'), 500);
  });

  const ctl = stoppable(server);

  await ctl.start();
  const port = ctl.port;

  const signal = AbortSignal.timeout(200);
  const promise = Promise.race(
    Array.from({ length: 10 }).map((_, i) =>
      fetch(`http://localhost:${port}`, {
        signal: i >= 5 ? signal : undefined,
      }),
    ),
  );

  await delay(100);

  expect(ctl.inspect()).toEqual({ sockets: 10, requests: 10 });
  await expect(promise).rejects.toThrow(
    /The operation was aborted due to timeout/,
  );

  await delay(0);

  expect(ctl.inspect()).toEqual({ sockets: 5, requests: 5 });
});

test('stoppable does not leak closed sockets when a handler finishes after disconnect', async () => {
  let finishResponse!: () => void;
  const server = http.createServer((_req, res) => {
    finishResponse = () => res.end('late');
  });
  const ctl = stoppable(server, 50);
  await ctl.start();

  const controller = new AbortController();
  const req = fetch(`http://localhost:${ctl.port}`, {
    signal: controller.signal,
  });
  await vi.waitFor(() => expect(finishResponse).toBeTypeOf('function'));
  controller.abort();

  await expect(req).rejects.toThrow();

  await vi.waitFor(() =>
    expect(ctl.inspect()).toEqual({ sockets: 0, requests: 0 }),
  );

  // Finishing after socket close must not re-insert the dead socket
  finishResponse();
  await delay(10);

  expect(ctl.inspect()).toEqual({ sockets: 0, requests: 0 });

  // Stopping gracefully clears the destroy timer and allows clean restart
  expect(await ctl.stop()).toBe(true);

  await ctl.start();
  await delay(80);
  finishResponse = undefined as any;
  const req2 = fetch(`http://localhost:${ctl.port}`, {
    headers: { connection: 'close' },
  });
  await vi.waitFor(() => expect(finishResponse).toBeTypeOf('function'));
  finishResponse();

  await expect(req2).resolves.toMatchResponse(200);
  expect(await ctl.stop()).toBe(true);
});

test('createExpressServer respects explicit trustProxy: false even if app had trust proxy enabled', () => {
  const app = createRouter();
  app.setTrustProxy(true);
  createExpressServer(app, { trustProxy: false });

  expect(app.trustProxy).toBe(false);
});
