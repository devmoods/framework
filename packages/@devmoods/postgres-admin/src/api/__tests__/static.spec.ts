import nodeFs from 'node:fs';
import * as fs from 'node:fs/promises';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout } from 'node:timers/promises';

import {
  after,
  before,
  createRouter,
  errorHandler,
  type RequestHandler,
} from '@devmoods/express-extras';
import { createTestClient } from '@devmoods/express-extras/vitest';

import { serveClientFiles } from '../static.js';

describe('serveClientFiles()', () => {
  const REVALIDATED = 'public, max-age=0';
  const IMMUTABLE = 'public, max-age=31536000, immutable';
  let clientDir: string;

  beforeEach(async () => {
    clientDir = await fs.mkdtemp(path.join(os.tmpdir(), 'postgres-admin-'));
    const manifest = {
      '_index.html': {
        file: 'assets/index-BRmlVPGn.js',
        css: ['assets/index-bAbN5B6p.css'],
        assets: ['assets/logo-D3adB_ef.png'],
      },
      'src/settings.ts': { file: 'assets/app-settings.js' },
    };
    const files = {
      '.vite/manifest.json': JSON.stringify(manifest),
      'assets/index-BRmlVPGn.js': 'js',
      'assets/index-bAbN5B6p.css': 'css',
      'assets/logo-D3adB_ef.png': 'png',
      'assets/app-settings.js': 'no hash in the name',
      'assets/photo-Ab12Cd34.png': 'not in the manifest',
      '_index.html': 'html',
    };

    for (const [name, content] of Object.entries(files)) {
      const file = path.join(clientDir, name);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, content);
    }
  });

  afterEach(async () => {
    await fs.rm(clientDir, { recursive: true });
  });

  function createClient(...middleware: RequestHandler[]) {
    const app = createRouter();
    app.use(before({ cookies: false }));
    app.use(...middleware, serveClientFiles(clientDir));
    app.use(after(), errorHandler());
    return createTestClient(app);
  }

  // `send` reads the files with `createReadStream()`
  function mockRead(read: (stream: Readable) => Promise<void>) {
    vi.spyOn(nodeFs, 'createReadStream').mockImplementation(() => {
      const stream = new Readable({ read() {} });
      read(stream).catch((error: Error) => stream.destroy(error));
      return stream as nodeFs.ReadStream;
    });
  }

  test.each([
    ['/assets/index-BRmlVPGn.js', IMMUTABLE],
    ['/assets/index-bAbN5B6p.css', IMMUTABLE],
    ['/assets/logo-D3adB_ef.png', IMMUTABLE],
    ['/assets/app-settings.js', REVALIDATED],
    ['/assets/photo-Ab12Cd34.png', REVALIDATED],
    ['/_index.html', REVALIDATED],
  ])('%s gets %s', async (url, expected) => {
    const client = await createClient();

    const response = await client.get(url);

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(expected);
    expect(response.headers.get('etag')).not.toBeNull();
  });

  test('does no I/O on creation and reads the manifest once across concurrent and repeated requests', async () => {
    const readSpy = vi.spyOn(nodeFs.promises, 'readFile');
    const middleware = serveClientFiles(clientDir);

    expect(readSpy).not.toHaveBeenCalled();

    const app = createRouter();
    app.use(before({ cookies: false }));
    app.use(middleware);
    app.use(after(), errorHandler());
    const client = await createTestClient(app);

    const [first, second] = await Promise.all([
      client.get('/assets/index-BRmlVPGn.js'),
      client.get('/assets/index-bAbN5B6p.css'),
    ]);
    const third = await client.get('/assets/index-BRmlVPGn.js');

    expect(first.headers.get('cache-control')).toBe(IMMUTABLE);
    expect(second.headers.get('cache-control')).toBe(IMMUTABLE);
    expect(third.headers.get('cache-control')).toBe(IMMUTABLE);
    expect(readSpy).toHaveBeenCalledTimes(1);
  });

  test('a response that sets a cookie is not kept', async () => {
    const client = await createClient((req, res, next) => {
      res.cookie('aid', '1');
      next();
    });

    const response = await client.get('/assets/index-BRmlVPGn.js');

    expect(response.headers.getSetCookie()).toHaveLength(1);
    expect(response.headers.get('cache-control')).toBe(REVALIDATED);
  });

  test('a Cache-Control that the app has set is kept', async () => {
    const client = await createClient((req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    });

    const response = await client.get('/assets/index-BRmlVPGn.js');

    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test.each([
    [412, { 'If-Match': '"x"' }],
    [416, { Range: 'bytes=99999999-' }],
  ])('a %i for a hashed file is not kept', async (status, headers) => {
    const client = await createClient();

    const response = await client.get('/assets/index-BRmlVPGn.js', { headers });

    expect(response.status).toBe(status);
    expect(response.headers.get('cache-control')).toBe(REVALIDATED);
  });

  test('an error for a hashed file keeps the Cache-Control of the app', async () => {
    const client = await createClient((req, res, next) => {
      res.setHeader('Cache-Control', 'no-store');
      next();
    });

    const response = await client.get('/assets/index-BRmlVPGn.js', {
      headers: { 'If-Match': '"x"' },
    });

    expect(response.status).toBe(412);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('a file that can not be read is not kept', async () => {
    mockRead(() => Promise.reject(new Error('read failed')));
    const client = await createClient();

    const response = await client.get('/assets/index-BRmlVPGn.js');

    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe(REVALIDATED);
  });

  test('a read that fails after the headers are sent gives the error of the read', async () => {
    mockRead(async (stream) => {
      stream.push('j');
      // The first chunk, and the headers with it, are sent before this
      await setTimeout(20);
      throw new Error('read failed');
    });
    const errors: unknown[] = [];
    const app = createRouter();
    app.use(before({ cookies: false }));
    app.use(serveClientFiles(clientDir));
    app.use(errorHandler({ onError: (error) => errors.push(error) }));
    await using client = await createTestClient(http.createServer(app));

    await expect(
      client.get('/assets/index-BRmlVPGn.js').then((r) => r.text()),
    ).rejects.toThrow();

    expect(errors).toEqual([
      expect.objectContaining({ message: 'read failed' }),
    ]);
  });

  test('falls back to public, max-age=0 when the manifest is missing', async () => {
    await fs.rm(path.join(clientDir, '.vite/manifest.json'));
    const client = await createClient();

    const response = await client.get('/assets/index-BRmlVPGn.js');

    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe(REVALIDATED);
  });

  test('passes non-ENOENT manifest errors to errorHandler and retries on the next request', async () => {
    const readSpy = vi.spyOn(nodeFs.promises, 'readFile');
    readSpy.mockRejectedValueOnce(
      Object.assign(new Error('permission denied'), { code: 'EACCES' }),
    );
    const client = await createClient();

    const failed = await client.get('/assets/index-BRmlVPGn.js');

    expect(failed.status).toBe(500);

    const recovered = await client.get('/assets/index-BRmlVPGn.js');

    expect(recovered.status).toBe(200);
    expect(recovered.headers.get('cache-control')).toBe(IMMUTABLE);
  });

  test('passes unknown paths to the next middleware', async () => {
    const client = await createClient();

    const response = await client.get('/does-not-exist');

    expect(response.status).toBe(404);
  });
});
