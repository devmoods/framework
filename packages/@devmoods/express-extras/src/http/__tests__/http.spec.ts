import * as fs from 'node:fs/promises';
import { type IncomingMessage } from 'node:http';
import { BlockList } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';

import { createAppFetch } from '../../appFetch.js';
import { errorHandler } from '../../errors.js';
import { before, rawParser } from '../../middleware.js';
import { createRouter } from '../../router.js';
import { createTestClient } from '../../vitest/index.js';
import { negotiateAccept } from '../request.js';
import { serializeCookie } from '../response.js';
import { sendFile } from '../sendFile.js';
import { routeChannel, TrieRouter, type RouteMatchEvent } from '../trie.js';
import {
  compileTrustProxy,
  DEFAULT_TRUST_PROXY,
  resolveClientIp,
  resolveHost,
  resolveProtocol,
} from '../trustProxy.js';

describe('trustProxy', () => {
  test('a change to trustProxy applies to the next request', async () => {
    const app = createRouter().setTrustProxy(true);
    const client = await createTestClient(app);
    const headers = {
      'x-forwarded-for': '203.0.113.5',
      'x-forwarded-proto': 'https',
      'x-forwarded-host': 'proxy.example',
    };
    app.get('/', (req) => {
      app.setTrustProxy(false);
      return { ip: req.ip, secure: req.secure, host: req.host };
    });

    await expect(client.get('/', { headers })).resolves.toMatchResponse(200, {
      ip: '203.0.113.5',
      secure: true,
      host: 'proxy.example',
    });
    await expect(client.get('/', { headers })).resolves.toMatchResponse(200, {
      ip: '127.0.0.1',
      secure: false,
      host: 'localhost',
    });
  });

  test('requests reuse the proxy getters and read their own headers', async () => {
    const app = createRouter().setTrustProxy(DEFAULT_TRUST_PROXY);
    const client = await createTestClient(app);
    const descriptors: PropertyDescriptorMap[] = [];
    app.get('/', (req) => {
      descriptors.push(Object.getOwnPropertyDescriptors(req));
      return { host: req.host };
    });

    for (const host of ['one.example', 'two.example']) {
      await expect(
        client.get('/', { headers: { 'x-forwarded-host': host } }),
      ).resolves.toMatchResponse(200, { host });
    }

    for (const name of ['ip', 'protocol', 'secure', 'host']) {
      const getter = descriptors[0][name].get;

      expect(getter, name).toBeTypeOf('function');
      expect(descriptors[1][name].get, name).toBe(getter);
    }
  });

  test('only the last peer reuses its subnet check in the same rule set', () => {
    const trust = compileTrustProxy(DEFAULT_TRUST_PROXY);
    const other = compileTrustProxy('loopback');
    const proxy = '::ffff:10.0.0.1';
    const client = '203.0.113.5';
    const check = vi.spyOn(BlockList.prototype, 'check');

    expect(trust(proxy, 0)).toBe(true);
    expect(other(proxy, 0)).toBe(false);
    expect(trust(client, 1)).toBe(false);
    expect(trust(proxy, 0)).toBe(true);
    expect(check).toHaveBeenCalledTimes(3);

    expect(trust(client, 0)).toBe(false);
    expect(trust(client, 1)).toBe(false);
    expect(trust(client, 0)).toBe(false);
    expect(trust(proxy, 0)).toBe(true);
    expect(check).toHaveBeenCalledTimes(6);
  });

  test('a custom trust function can change its answer for the same peer', () => {
    let allowed = true;
    const trust = compileTrustProxy(() => allowed);

    expect(trust('127.0.0.1', 0)).toBe(true);

    allowed = false;

    expect(trust('127.0.0.1', 0)).toBe(false);
  });

  test('compileTrustProxy supports booleans, numbers, functions, presets, IPs, and CIDRs', () => {
    expect(compileTrustProxy(false)('127.0.0.1', 0)).toBe(false);
    expect(compileTrustProxy(true)('1.2.3.4', 0)).toBe(true);
    expect(compileTrustProxy(2)('1.2.3.4', 1)).toBe(true);
    expect(compileTrustProxy(2)('1.2.3.4', 2)).toBe(false);
    expect(compileTrustProxy((ip) => ip === '9.9.9.9')('9.9.9.9', 0)).toBe(
      true,
    );
    expect(compileTrustProxy('')('127.0.0.1', 0)).toBe(false);
    expect(compileTrustProxy([])('127.0.0.1', 0)).toBe(false);

    const preset = compileTrustProxy(`${DEFAULT_TRUST_PROXY}, linklocal`);

    expect(preset('127.0.0.1', 0)).toBe(true);
    expect(preset('::ffff:127.0.0.1', 0)).toBe(true);
    expect(preset('::1', 0)).toBe(true);
    expect(preset('10.0.0.5', 0)).toBe(true);
    expect(preset('172.16.1.2', 0)).toBe(true);
    expect(preset('192.168.1.1', 0)).toBe(true);
    expect(preset('169.254.1.1', 0)).toBe(true);
    expect(preset('fe80::1', 0)).toBe(true);
    expect(preset('fc00::1', 0)).toBe(true);
    expect(preset('203.0.113.5', 0)).toBe(false);
    expect(preset('not-an-ip', 0)).toBe(false);
    expect(preset('::ffff:not-an-ip', 0)).toBe(false);
    expect(preset('   ', 0)).toBe(false);

    const custom = compileTrustProxy(['203.0.113.10', '198.51.100.0/24']);

    expect(custom('203.0.113.10', 0)).toBe(true);
    expect(custom('198.51.100.42', 0)).toBe(true);
    expect(custom('198.51.101.1', 0)).toBe(false);

    expect(() => compileTrustProxy('bad-ip')).toThrow(TypeError);
    expect(() => compileTrustProxy('bad-ip/24')).toThrow(TypeError);
    expect(() => compileTrustProxy('10.0.0.0/abc')).toThrow(TypeError);
  });

  test('compileTrustProxy checks the prefix of a subnet', () => {
    for (const bad of [
      '10.0.0.0/33',
      '10.0.0.0/-1',
      '10.0.0.0/8x',
      '10.0.0.0/',
      '10.0.0.0/1e1',
      'fc00::/129',
      '::ffff:10.0.0.0/64',
      '::ffff:10.0.0.0/129',
    ]) {
      expect(() => compileTrustProxy(bad), bad).toThrow(
        `Invalid trustProxy subnet: ${bad}`,
      );
    }

    const v4 = compileTrustProxy('1.2.3.4/0');

    expect(v4('8.8.8.8', 0)).toBe(true);
    expect(v4('::ffff:8.8.8.8', 0)).toBe(true);
  });

  test('compileTrustProxy reads an IPv4-mapped subnet as its IPv4 subnet', () => {
    // An IPv6 prefix: 96 bits of ::ffff:, then 8 of the IPv4 address
    const mapped = compileTrustProxy('::ffff:10.0.0.0/104');
    // An IPv4 prefix, as before
    const short = compileTrustProxy('::ffff:10.0.0.0/8');

    for (const trust of [mapped, short]) {
      expect(trust('10.1.2.3', 0)).toBe(true);
      expect(trust('::ffff:10.1.2.3', 0)).toBe(true);
      expect(trust('::ffff:a01:203', 0)).toBe(true);
      expect(trust('11.1.2.3', 0)).toBe(false);
      expect(trust('::1', 0)).toBe(false);
    }

    expect(compileTrustProxy('::ffff:10.1.2.3/128')('10.1.2.3', 0)).toBe(true);
    expect(compileTrustProxy('::ffff:10.1.2.3/128')('10.1.2.4', 0)).toBe(false);
  });

  test('resolveClientIp, resolveProtocol, and resolveHost', () => {
    const trust = compileTrustProxy(DEFAULT_TRUST_PROXY);
    const noSocket = { headers: {} } as IncomingMessage;

    expect(resolveClientIp(noSocket, trust)).toBeUndefined();
    expect(resolveProtocol(noSocket, trust)).toBe('http');
    expect(resolveHost(noSocket, trust)).toBe('');

    const untrustedReq = {
      socket: { remoteAddress: '203.0.113.5', encrypted: true },
      headers: {
        'x-forwarded-for': '198.51.100.1',
        'x-forwarded-proto': 'http',
        'x-forwarded-host': 'evil.example',
        host: 'app.example',
      },
    } as unknown as IncomingMessage;

    expect(resolveClientIp(untrustedReq, trust)).toBe('203.0.113.5');
    expect(resolveProtocol(untrustedReq, trust)).toBe('https');
    expect(resolveHost(untrustedReq, trust)).toBe('app.example');

    const trustedReq = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        'x-forwarded-for': ['198.51.100.1', '10.0.0.2'],
        'x-forwarded-proto': ['https, http'],
        'x-forwarded-host': ['proxy.example, internal.local'],
        host: 'localhost',
      },
    } as unknown as IncomingMessage;

    expect(resolveClientIp(trustedReq, trust)).toBe('198.51.100.1');
    expect(resolveProtocol(trustedReq, trust)).toBe('https');
    expect(resolveHost(trustedReq, trust)).toBe('proxy.example');

    // All hops trusted -> returns leftmost address
    const allTrusted = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        'x-forwarded-for': '10.0.0.1, 10.0.0.2',
        'x-forwarded-proto': '   ',
        'x-forwarded-host': '   ',
        host: 'fallback.local',
      },
    } as unknown as IncomingMessage;

    expect(resolveClientIp(allTrusted, trust)).toBe('10.0.0.1');
    expect(resolveProtocol(allTrusted, trust)).toBe('http');
    expect(resolveHost(allTrusted, trust)).toBe('fallback.local');

    // Empty X-Forwarded-For falls back to remoteAddress; missing x-forwarded-host
    const noXff = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: {
        'x-forwarded-proto': 'https',
        host: 'direct.local',
      },
    } as unknown as IncomingMessage;

    expect(resolveClientIp(noXff, trust)).toBe('127.0.0.1');
    expect(resolveProtocol(noXff, trust)).toBe('https');
    expect(resolveHost(noXff, trust)).toBe('direct.local');

    const singleHost = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: { 'x-forwarded-host': 'single.example' },
    } as unknown as IncomingMessage;

    expect(resolveHost(singleHost, trust)).toBe('single.example');
    expect(resolveProtocol(singleHost, trust)).toBe('http');
  });
});

describe('negotiateAccept', () => {
  test('matches each list of candidates against the current header', () => {
    const html = 'text/html, application/json;q=0.5';
    const json = 'text/html;q=0, application/json';

    expect(negotiateAccept(html, ['json', 'html'])).toBe('html');
    expect(negotiateAccept(json, 'html')).toBe(false);
    expect(negotiateAccept(html, 'json')).toBe('json');
    expect(negotiateAccept(json, ['html', 'json'])).toBe('json');
  });

  function splitsFor(header: string) {
    const split = vi.spyOn(String.prototype, 'split');

    negotiateAccept(header, 'html');
    const calls = split.mock.calls.length;
    split.mockRestore();
    return calls;
  }

  test('keeps at most eight parsed lists and reuses them across calls', () => {
    const headers = Array.from({ length: 9 }, (_, i) =>
      `text/html, application/json;q=0.${i}`.padEnd(256),
    );

    for (const header of headers) {
      negotiateAccept(header, 'json');
    }

    expect(splitsFor(headers[1])).toBe(0);
    expect(splitsFor(headers[0])).toBeGreaterThan(0);
  });

  test('does not keep single values or lists longer than 256 characters', () => {
    for (const header of ['text/html', 'text/html, */*'.padEnd(257)]) {
      negotiateAccept(header, 'html');

      expect(splitsFor(header)).toBeGreaterThan(0);
    }
  });

  test('handles missing header, empty candidates, wildcards, q-values, and invalid specs', () => {
    expect(negotiateAccept(undefined, [])).toBe(false);
    expect(negotiateAccept(undefined, ['html', 'json'])).toBe('html');
    expect(negotiateAccept('', 'json')).toBe('json');
    expect(negotiateAccept('invalid', ['html'])).toBe(false);
    expect(negotiateAccept('text/html', ['badcandidate'])).toBe(false);
    expect(negotiateAccept('text/html;q=0', ['html'])).toBe(false);
    expect(
      negotiateAccept('text/html;level=1;q=0.9, text/html;q=0.5', ['html']),
    ).toBe('html');
    expect(
      negotiateAccept('text/html;q=invalid, application/json;q=0.8', [
        'html',
        'json',
      ]),
    ).toBe('json');
    expect(
      negotiateAccept(
        'text/*;q=0.5, text/html;;q=0.9, , ;bad, text/plain;foo;q=0.2',
        ['text', 'html'],
      ),
    ).toBe('html');
    expect(negotiateAccept('text/html;q=0.4, text/html;q=0.8', ['html'])).toBe(
      'html',
    );
    expect(
      negotiateAccept('application/json, text/html', ['html', 'json']),
    ).toBe('json');
    // Higher specificity wins on equal q even when listed later
    expect(negotiateAccept('*/*, application/json', ['html', 'json'])).toBe(
      'json',
    );
    expect(
      negotiateAccept('*/*;q=0.1, application/*;q=0.5', ['html', 'json']),
    ).toBe('json');
  });
});

describe('serializeCookie', () => {
  test('serializes all standard cookie attributes', () => {
    const expires = new Date('2030-01-01T00:00:00.000Z');

    expect(
      serializeCookie('sid', 'a b', {
        maxAge: 60_000,
        domain: 'example.com',
        path: '/app',
        httpOnly: true,
        secure: true,
        partitioned: true,
        priority: 'high',
        sameSite: true,
      }),
    ).toContain(
      'sid=a%20b; Max-Age=60; Domain=example.com; Path=/app; Expires=',
    );
    expect(
      serializeCookie('a', '1', {
        expires,
        priority: 'low',
        sameSite: 'lax',
      }),
    ).toBe(
      'a=1; Path=/; Expires=Tue, 01 Jan 2030 00:00:00 GMT; Priority=Low; SameSite=Lax',
    );
    expect(
      serializeCookie('b', '2', {
        priority: 'medium',
        sameSite: 'strict',
        path: '',
      }),
    ).toBe('b=2; Priority=Medium; SameSite=Strict');
    expect(
      serializeCookie('c', '3', {
        sameSite: 'none',
        maxAge: 1000,
        expires,
      }),
    ).toBe(
      'c=3; Max-Age=1; Path=/; Expires=Tue, 01 Jan 2030 00:00:00 GMT; SameSite=None',
    );
    expect(() => serializeCookie('bad;name', '1')).toThrow(TypeError);
    expect(() => serializeCookie('bad=name', '1')).toThrow(TypeError);
    expect(() =>
      serializeCookie('ok', 'a; HttpOnly', { encode: (v) => v }),
    ).toThrow(TypeError);
    expect(() => serializeCookie('ok', '1', { domain: 'a.com; evil' })).toThrow(
      TypeError,
    );
    expect(() => serializeCookie('ok', '1', { path: '/\r\n' })).toThrow(
      TypeError,
    );
  });
});

describe('TrieRouter & Response helpers', () => {
  test('a mounted router keeps a JSON override on just that response', async () => {
    const app = createRouter();
    const api = createRouter();
    api.get('/', () => ({ ok: true }));

    app.use('/wrapped', (_req, res, next) => {
      const json = res.json.bind(res);
      res.json = (body) => json({ wrapped: body });
      next();
    });
    app.use('/wrapped', api);
    app.use('/plain', api);

    const client = await createTestClient(app);
    const [wrapped, plain] = await Promise.all([
      client.get('/wrapped'),
      client.get('/plain'),
    ]);

    await expect(wrapped).toMatchResponse(200, { wrapped: { ok: true } });
    await expect(plain).toMatchResponse(200, { ok: true });
  });

  test('responses reuse the same six helper functions', async () => {
    const app = createRouter();
    const descriptors: PropertyDescriptorMap[] = [];
    app.get('/', (_req, res) => {
      descriptors.push(Object.getOwnPropertyDescriptors(res));
      return 204;
    });

    const client = await createTestClient(app);
    await client.get('/');
    await client.get('/');

    for (const name of [
      'status',
      'append',
      'cookie',
      'json',
      'send',
      'redirect',
    ]) {
      const method = descriptors[0][name].value;

      expect(method, name).toBeTypeOf('function');
      expect(descriptors[1][name].value, name).toBe(method);
    }
  });

  test.each([
    ['text', 'Café 🏡'],
    ['JSON', { name: 'Café 🏡' }],
  ] as const)(
    'HEAD counts the UTF-8 bytes of the %s response without copying it',
    async (_, body) => {
      const app = createRouter();
      app.get('/', () => body);
      const fetch = createAppFetch(app);
      const url = 'http://localhost/';

      const payload = await (await fetch(url)).text();
      const from = vi.spyOn(Buffer, 'from');

      const head = await fetch(url, { method: 'HEAD' });
      const copied = from.mock.calls.some(([value]) => value === payload);
      from.mockRestore();

      expect(head.headers.get('content-length')).toBe(
        String(Buffer.byteLength(payload)),
      );
      expect(copied).toBe(false);
    },
  );

  test('supports omitting {}, sibling param names, partial-segment params, wildcards, and HEAD', async () => {
    const app = createRouter();
    const matchedEvents: RouteMatchEvent[] = [];
    const onRoute = (msg: unknown) => {
      matchedEvents.push(msg as RouteMatchEvent);
    };
    routeChannel.subscribe(onRoute);

    try {
      app.get('/users/:id', (req) => ({ kind: 'user', id: req.params.id }));
      app.get('/users/:userId/posts', (req) => ({
        kind: 'posts',
        userId: req.params.userId,
      }));
      app.get('/files/:file.:ext', (req) => ({
        file: req.params.file,
        ext: req.params.ext,
      }));
      app.get('/files/:file.:ext/info', (req) => ({
        info: `${req.params.file}.${req.params.ext}`,
      }));
      app.get('/assets/*path', (req) => ({ path: req.params.path }));
      app.post('/assets/*path', (req) => ({ posted: req.params.path }));
      app.use('/dup{/:x}', (_req, _res, next) => next());
      app.get('/dup/:x', () => ({ dup: true }));
      app.get('/after-end', (_req, res, next) => {
        res.end('done');
        next(new Error('late'));
      });
      app.get('/empty', (_req, res) => {
        res.status(204).send(null);
      });
      app.get('/not-modified', (_req, res) => {
        res.status(304).send(null);
      });
      app.get('/empty-200', (_req, res) => {
        res.send(undefined);
      });
      app.get('/empty-200-cl', (_req, res) => {
        res.setHeader('Content-Length', 0);
        res.send(undefined);
      });
      app.get('/buf', (_req, res) => {
        res.send(Buffer.from('hello'));
      });
      app.get('/buf-ct', (_req, res) => {
        res.setHeader('Content-Type', 'application/pdf');
        res.send(Buffer.from('pdf'));
      });
      app.get('/json-ct', (_req, res) => {
        res.setHeader('Content-Type', 'application/problem+json');
        res.json({ ok: true });
      });
      app.get('/json-undefined', (_req, res) => {
        res.json(undefined);
      });
      app.get('/send-function', (_req, res) => {
        res.send(() => {});
      });
      app.get('/text-charset', (_req, res) => {
        res.setHeader('Content-Type', 'text/plain; charset=iso-8859-1');
        res.send('hi');
      });
      app.get('/redir', (_req, res) => {
        res.redirect(301, '/dest?a=1 2');
      });
      app.get('/redir-302', (_req, res) => {
        res.redirect('/simple');
      });
      app.get('/headers', (req, res) => {
        res.append('X-Test', 'a');
        res.append('X-Test', ['b', 'c']);
        res.append('X-Test', 'd');
        res.append('X-Pair', '1');
        res.append('X-Pair', '2');
        req.headers['x-multi'] = ['v1', 'v2'];
        return {
          ref: req.get('referrer'),
          x: req.get('x-custom'),
          multi: req.get('x-multi'),
        };
      });
      app.get(
        '/double-next',
        (_req, _res, next) => {
          next();
          next();
        },
        () => ({ ok: true }),
      );
      app.get('/sync-throw', () => {
        throw new Error('sync');
      });
      app.use('/sync-err', () => {
        throw new Error('mw-sync');
      });
      app.use('/sync-err', (err: Error, _req: any, res: any, _next: any) => {
        void _next;
        res.status(502).json({ caught: err.message });
      });
      app.use('/async-err', async () => {
        throw new Error('mw-async');
      });
      app.use('/async-err', (err: Error, _req: any, res: any, _next: any) => {
        void _next;
        res.status(502).json({ caught: err.message });
      });
      app.use('/skip-err', (_err: Error, _req: any, _res: any, next: any) => {
        next();
      });
      app.get('/skip-err', () => ({ ok: 'skipped' }));
      app.get('/text-plain', (_req, res) => {
        res.setHeader('Content-Type', 'text/plain');
        res.send('plain');
      });
      app.post(
        '/raw',
        rawParser({ type: 'application/octet-stream' }),
        (req) => {
          return { len: (req.body as Buffer).length };
        },
      );
      app.get('/throw-400', () => {
        const err = new Error('bad') as Error & { status: number };
        err.status = 400;
        throw err;
      });
      app.get('/throw-500', () => {
        throw new Error('boom');
      });
      // Sub-router mounted on parameterized path publishes low-cardinality route
      const sub = createRouter();
      sub.get('/items/:itemId', (req) => ({
        org: (req.params as Record<string, string>).org,
        itemId: req.params.itemId,
        fullPath: req.route?.fullPath,
      }));
      app.use('/orgs/:org', sub);

      // Subrequest inside request context does not publish route events
      app.get('/outer-sub', before(), async (req) => {
        const subFetch = createAppFetch(req.app);
        const r = await subFetch('http://localhost/users/99');
        return await r.json();
      });

      const client = await createTestClient(app);

      await expect(client.get('/users/42')).resolves.toMatchResponse(200, {
        kind: 'user',
        id: '42',
      });
      await expect(client.get('/users/42/posts')).resolves.toMatchResponse(
        200,
        {
          kind: 'posts',
          userId: '42',
        },
      );
      await expect(client.get('/files/report.pdf')).resolves.toMatchResponse(
        200,
        {
          file: 'report',
          ext: 'pdf',
        },
      );
      await expect(
        client.get('/files/report.pdf/info'),
      ).resolves.toMatchResponse(200, {
        info: 'report.pdf',
      });
      await expect(client.get('/assets/a/b/c.js')).resolves.toMatchResponse(
        200,
        {
          path: ['a', 'b', 'c.js'],
        },
      );
      await expect(client.post('/assets/x/y')).resolves.toMatchResponse(200, {
        posted: ['x', 'y'],
      });
      await expect(client.get('/dup/1')).resolves.toMatchResponse(200, {
        dup: true,
      });

      const noDot = await client.get('/files/nodot');

      expect(noDot.status).toBe(404);

      const afterEnd = await client.get('/after-end', { json: false });

      expect(await afterEnd.text()).toBe('done');

      // HEAD falls back to GET and omits body
      const headBuf = await client.fetch('/buf', {
        method: 'HEAD',
        json: false,
      });

      expect(headBuf.status).toBe(200);
      expect(await headBuf.text()).toBe('');

      const getBuf = await client.get('/buf', { json: false });

      expect(await getBuf.text()).toBe('hello');

      const headJson = await client.fetch('/users/42', {
        method: 'HEAD',
        json: false,
      });

      expect(headJson.status).toBe(200);

      const headRedir = await client.fetch('/redir', {
        method: 'HEAD',
        json: false,
      });

      expect(headRedir.status).toBe(301);
      expect(headRedir.headers.get('location')).toBe('/dest?a=1%202');

      const empty = await client.get('/empty');

      expect(empty.status).toBe(204);

      const notModified = await client.get('/not-modified');

      expect(notModified.status).toBe(304);

      const empty200 = await client.get('/empty-200');

      expect(empty200.status).toBe(200);

      const empty200Cl = await client.get('/empty-200-cl');

      expect(empty200Cl.status).toBe(200);

      const bufCt = await client.get('/buf-ct', { json: false });

      expect(bufCt.headers.get('content-type')).toBe('application/pdf');

      const jsonCt = await client.get('/json-ct');

      expect(jsonCt.headers.get('content-type')).toBe(
        'application/problem+json',
      );

      for (const url of ['/json-undefined', '/send-function']) {
        const emptyJson = await client.get(url, { json: false });

        expect(emptyJson.status).toBe(200);
        expect(emptyJson.headers.get('content-type')).toBe(
          'application/json; charset=utf-8',
        );
        expect(emptyJson.headers.get('content-length')).toBe('0');
        expect(await emptyJson.text()).toBe('');
      }
      const textCharset = await client.get('/text-charset', { json: false });

      expect(textCharset.headers.get('content-type')).toBe(
        'text/plain; charset=iso-8859-1',
      );

      const redir302 = await client.get('/redir-302', { json: false });

      expect(redir302.status).toBe(302);
      expect(redir302.headers.get('location')).toBe('/simple');

      const hdrs = await client.get('/headers', {
        headers: { referer: 'https://ref.example', 'x-custom': 'val' },
      });

      expect(hdrs.headers.get('x-test')).toBe('a, b, c, d');
      expect(hdrs.headers.get('x-pair')).toBe('1, 2');
      expect(hdrs.jsonData).toEqual({
        ref: 'https://ref.example',
        x: 'val',
        multi: 'v1, v2',
      });

      await expect(client.get('/double-next')).resolves.toMatchResponse(200, {
        ok: true,
      });
      await expect(client.get('/sync-err')).resolves.toMatchResponse(502, {
        caught: 'mw-sync',
      });
      await expect(client.get('/async-err')).resolves.toMatchResponse(502, {
        caught: 'mw-async',
      });
      await expect(client.get('/skip-err')).resolves.toMatchResponse(200, {
        ok: 'skipped',
      });

      const textPlainHead = await client.fetch('/text-plain', {
        method: 'HEAD',
        json: false,
      });

      expect(textPlainHead.headers.get('content-type')).toBe(
        'text/plain; charset=utf-8',
      );
      expect(app.trustProxy).toBe(false);

      const trailingSlash = await client.get('/users/42/');

      expect(trailingSlash.jsonData).toEqual({ kind: 'user', id: '42' });

      const rootSlashes = await client.get('///');

      expect(rootSlashes.status).toBe(404);

      const rawTrie = new TrieRouter();
      rawTrie.addRoute('GET', '/empty', []);

      expect(() => rawTrie.addRoute('GET', '/bad', [null as any])).toThrow(
        TypeError,
      );

      const rawRes = await client.post('/raw', {
        body: Buffer.from('abc'),
        headers: { 'content-type': 'application/octet-stream' },
      });

      expect(rawRes.jsonData).toEqual({ len: 3 });

      // Invalid percent-encoding yields 400
      const badUri = await client.get('/users/%E0%A4%A');

      expect(badUri.status).toBe(400);

      // Built-in fallback error & 404 responses
      const err400 = await client.get('/throw-400');

      expect(err400.status).toBe(400);

      const err500 = await client.get('/throw-500');

      expect(err500.status).toBe(500);
      await expect(
        client.fetch('/throw-500', {
          method: 'HEAD',
          json: false,
        }),
      ).rejects.toMatchObject({ response: { status: 500 } });
      await expect(
        client.fetch('/missing', {
          method: 'HEAD',
          json: false,
        }),
      ).rejects.toMatchObject({ response: { status: 404 } });

      expect(matchedEvents.some((e) => e.route === '/users/:id')).toBe(true);
      expect(
        matchedEvents.some((e) => e.route === '/users/:userId/posts'),
      ).toBe(true);

      // Parameterized mount publishes pattern, not concrete value
      await expect(client.get('/orgs/acme/items/7')).resolves.toMatchResponse(
        200,
        { org: 'acme', itemId: '7', fullPath: '/orgs/:org/items/:itemId' },
      );
      expect(
        matchedEvents.some((e) => e.route === '/orgs/:org/items/:itemId'),
      ).toBe(true);

      // Subrequest does not overwrite parent route event
      matchedEvents.length = 0;

      await expect(client.get('/outer-sub')).resolves.toMatchResponse(200, {
        kind: 'user',
        id: '99',
      });
      expect(matchedEvents.map((e) => e.route)).toEqual(['/outer-sub']);

      // Default 404 escapes HTML and sets nosniff + CSP
      const xss404 = await client.get('/<script>"&\'', { json: false });

      expect(xss404.status).toBe(404);
      expect(xss404.headers.get('x-content-type-options')).toBe('nosniff');
      expect(xss404.headers.get('content-security-policy')).toBe(
        "default-src 'none'",
      );
      expect(await xss404.text()).not.toContain('<script>');

      // Bad percent-encoding reaches errorHandler() after middleware runs
      const errApp = createRouter();
      const sawBefore = vi.fn();
      errApp.use((_req, _res, next) => {
        sawBefore();
        next();
      });
      errApp.get('/users/:id', (req) => ({ id: req.params.id }));
      errApp.use(errorHandler());
      const errClient = await createTestClient(errApp);
      const badEncoded = await errClient.get('/users/%E0%A4%A');

      expect(badEncoded.status).toBe(400);
      expect(sawBefore).toHaveBeenCalledOnce();
      expect(badEncoded.jsonData).toMatchObject({ status: 400 });

      // Error middleware on parameterized mount gets decoded params on valid URL
      // and preserves original error with raw params on bad % encoding
      const origErrApp = createRouter();
      origErrApp.use(() => {
        throw new Error('original-failure');
      });
      origErrApp.use('/:org', (err: Error, req: any, res: any, _next: any) => {
        void _next;
        res.status(502).json({ err: err.message, org: req.params.org });
      });
      const origErrClient = await createTestClient(origErrApp);

      await expect(origErrClient.get('/acme%20co')).resolves.toMatchResponse(
        502,
        { err: 'original-failure', org: 'acme co' },
      );
      await expect(origErrClient.get('/%E0%A4%A')).resolves.toMatchResponse(
        502,
        { err: 'original-failure', org: '%E0%A4%A' },
      );

      // No-op middleware registration with 0 handlers
      errApp.use('/noop');
    } finally {
      routeChannel.unsubscribe(onRoute);
    }
  });

  test('takes at most one trailing slash, like Express 5', async () => {
    const app = createRouter();
    app.get('/b', () => ({ route: 'b' }));
    app.get('/users/:id', (req) => ({ id: req.params.id }));
    app.get('/tabs/:id/:tab', (req) => ({ tab: req.params.tab }));
    app.get('/health{/:type}', (req) => ({ type: req.params.type ?? null }));
    app.get('/files/*path', (req) => ({ path: req.params.path }));
    const sub = createRouter();
    sub.get('/', (req) => ({ sub: 'root', baseUrl: req.baseUrl }));
    sub.get('/y', () => ({ sub: 'y' }));
    app.use('/x', sub);
    const client = await createTestClient(app);
    const status = async (url: string) => (await client.get(url)).status;

    await expect(client.get('/b')).resolves.toMatchResponse(200, {
      route: 'b',
    });
    await expect(client.get('/b/')).resolves.toMatchResponse(200, {
      route: 'b',
    });
    expect(await status('/b//')).toBe(404);
    expect(await status('/b///')).toBe(404);

    await expect(client.get('/users/42/')).resolves.toMatchResponse(200, {
      id: '42',
    });
    expect(await status('/users/42//')).toBe(404);
    expect(await status('/users//')).toBe(404);
    // A param never matches an empty segment.
    expect(await status('/tabs/42//')).toBe(404);
    expect(await status('/tabs//x')).toBe(404);

    await expect(client.get('/health')).resolves.toMatchResponse(200, {
      type: null,
    });
    await expect(client.get('/health/')).resolves.toMatchResponse(200, {
      type: null,
    });
    await expect(client.get('/health/live/')).resolves.toMatchResponse(200, {
      type: 'live',
    });
    expect(await status('/health//')).toBe(404);
    expect(await status('/health/live//')).toBe(404);

    // A wildcard takes the empty segment. (Express 5 also keeps the last
    // slash in the value; see "Not like Express 5" in docs/router.md.)
    await expect(client.get('/files/a//')).resolves.toMatchResponse(200, {
      path: ['a', ''],
    });

    await expect(client.get('/x/')).resolves.toMatchResponse(200, {
      sub: 'root',
      baseUrl: '/x',
    });
    // Like Express 5: the mount takes `/x`, and the router gets `//`.
    await expect(client.get('/x//')).resolves.toMatchResponse(200, {
      sub: 'root',
      baseUrl: '/x',
    });
    expect(await status('/x///')).toBe(404);
    await expect(client.get('/x/y/')).resolves.toMatchResponse(200, {
      sub: 'y',
    });
    expect(await status('/x/y//')).toBe(404);
    expect(await status('/x/y///')).toBe(404);
  });
});

describe('res.redirect', () => {
  const cases: [url: string, location: string][] = [
    // Already encoded URLs are sent as is.
    ['https://x/?a=%3A%2F', 'https://x/?a=%3A%2F'],
    [
      `https://login.example/authorize?${new URLSearchParams({
        redirect_uri: 'https://app.example/callback?x=1',
        scope: 'openid profile',
      })}`,
      'https://login.example/authorize?redirect_uri=https%3A%2F%2Fapp.example%2Fcallback%3Fx%3D1&scope=openid+profile',
    ],
    [
      `/search?q=${encodeURIComponent('a b/æ%')}`,
      '/search?q=a%20b%2F%C3%A6%25',
    ],
    ['/a%2fb%E2%82%AC', '/a%2fb%E2%82%AC'],
    // A % that does not start a %XX escape is encoded.
    ['/100%', '/100%25'],
    ['/a%zz', '/a%25zz'],
    ['/a%2', '/a%252'],
    ['/a%%41', '/a%25%41'],
    // Characters not allowed in a URL are encoded.
    ['/a b?c=d e', '/a%20b?c=d%20e'],
    ['/æøå', '/%C3%A6%C3%B8%C3%A5'],
    ['/"<>`{}', '/%22%3C%3E%60%7B%7D'],
    ['/😀', '/%F0%9F%98%80'],
    ['/a\uD800b', '/a%EF%BF%BDb'],
    ['/a\r\nSet-Cookie: x=1', '/a%0D%0ASet-Cookie:%20x=1'],
    [
      `/${' '.repeat(3000)}${'%'.repeat(3000)}`,
      `/${'%20'.repeat(3000)}${'%25'.repeat(3000)}`,
    ],
    // Characters encodeurl keeps.
    ['/[]^|#x', '/[]^|#x'],
    // Unlike encodeurl, \ is encoded, since browsers read it as /.
    ['/\\evil.com', '/%5Cevil.com'],
    ['', ''],
  ];

  test.each(cases)('encodes %j as %j', async (url, location) => {
    const app = createRouter();
    app.get('/', (_req, res) => {
      res.redirect(url);
    });
    const client = await createTestClient(app);
    const res = await client.get('/', { json: false });

    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe(location);
    expect(await res.text()).toBe(`Found. Redirecting to ${location}`);
  });
});

describe('sendFile', () => {
  test('streams an existing file, encodes special characters, and rejects invalid/missing paths', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sendfile-test-'));
    try {
      await fs.writeFile(path.join(tmpDir, 'hello.txt'), 'hello world');
      await fs.writeFile(path.join(tmpDir, 'a#b%20c.txt'), 'special');

      const app = createRouter();
      app.get('/file/:name', async (req, res) => {
        await sendFile(req, res, req.params.name, { root: tmpDir });
      });
      app.get('/special', async (req, res) => {
        await sendFile(req, res, 'a#b%20c.txt', { root: tmpDir });
      });
      app.get('/relative-no-root', async (req, res) => {
        await sendFile(req, res, 'relative.txt');
      });

      const client = await createTestClient(app);
      const ok = await client.get('/file/hello.txt', { json: false });

      expect(ok.status).toBe(200);
      expect(await ok.text()).toBe('hello world');

      const special = await client.get('/special', { json: false });

      expect(special.status).toBe(200);
      expect(await special.text()).toBe('special');

      const missing = await client.get('/file/nope.txt');

      expect(missing.status).toBe(404);

      const rel = await client.get('/relative-no-root');

      expect(rel.status).toBe(500);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
