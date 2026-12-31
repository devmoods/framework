import { type IncomingMessage, type ServerResponse } from 'node:http';

import * as fc from 'fast-check';

import {
  expandPathTokens,
  MAX_PATH_VARIANTS,
  parsePath,
  type FlatPathToken,
} from '../path.js';
import { extractPathname } from '../request.js';
import { TrieRouter } from '../trie.js';
import {
  type Application,
  type MiddlewareHandler,
  type NextFunction,
  type ParamsDictionary,
  type Request,
  type Response,
} from '../types.js';

interface TraceEvent {
  id: string;
  isErrorHandler: boolean;
  errStatus: number | null;
  errMessage: string | null;
  params: ParamsDictionary;
  baseUrl: string;
  url: string;
  path: string;
  routePath: string | null;
  routeFullPath: string | null;
}

interface DispatchResult {
  events: TraceEvent[];
  finalStatus: number;
  finalErrStatus: number | null;
  finalErrMessage: string | null;
  restored: {
    baseUrl: string;
    url: string;
    path: string;
    params: ParamsDictionary;
  } | null;
}

function cloneParams(params: ParamsDictionary): ParamsDictionary {
  const out: ParamsDictionary = {};

  for (const [k, v] of Object.entries(params)) {
    out[k] = Array.isArray(v) ? [...v] : v;
  }
  return out;
}

function extractErrInfo(err: unknown): {
  status: number | null;
  message: string | null;
} {
  if (err == null) {
    return { status: null, message: null };
  }
  const candidate = err as {
    status?: unknown;
    statusCode?: unknown;
    message?: unknown;
  };
  const rawStatus = candidate.status ?? candidate.statusCode;
  return {
    status: typeof rawStatus === 'number' ? rawStatus : null,
    message: typeof candidate.message === 'string' ? candidate.message : null,
  };
}

// ---------------------------------------------------------------------------
// Minimal, obviously correct linear Express-5 reference matcher
// ---------------------------------------------------------------------------

type RefSegment =
  | { kind: 'static'; value: string }
  | { kind: 'param'; name: string }
  | { kind: 'wildcard'; name: string }
  | { kind: 'pattern'; regex: RegExp; paramNames: string[] };

interface RefLayer {
  kind: 'middleware' | 'route';
  method?: string;
  path: string;
  mountPath?: string;
  variants: RefSegment[][];
  handlers: MiddlewareHandler[];
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function refCompileVariant(tokens: FlatPathToken[]): RefSegment[] {
  const groups: FlatPathToken[][] = [];
  let cur: FlatPathToken[] = [];
  const flush = () => {
    if (cur.length > 0) {
      groups.push(cur);
      cur = [];
    }
  };

  for (const tok of tokens) {
    if (tok.type !== 'text') {
      cur.push(tok);
      continue;
    }
    const parts = tok.value.split('/');

    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        flush();
      }
      if (parts[i]) {
        cur.push({ type: 'text', value: parts[i] });
      }
    }
  }
  flush();

  return groups.map((group): RefSegment => {
    if (group.length === 1) {
      const only = group[0];
      if (only.type === 'text') {
        return { kind: 'static', value: only.value };
      }
      if (only.type === 'param') {
        return { kind: 'param', name: only.name };
      }
      return { kind: 'wildcard', name: only.name };
    }
    const paramNames: string[] = [];
    let src = '^';

    for (const tok of group) {
      if (tok.type === 'text') {
        src += escapeRegex(tok.value);
      } else {
        paramNames.push(tok.name);
        src += '(.+?)';
      }
    }
    src += '$';
    return { kind: 'pattern', regex: new RegExp(src), paramNames };
  });
}

function refSplitPathname(pathname: string): string[] {
  const start = pathname.charCodeAt(0) === 47 ? 1 : 0;
  let end = pathname.length;
  if (end > start && pathname.charCodeAt(end - 1) === 47) {
    end--;
  }
  if (start >= end) {
    return [];
  }
  return pathname.slice(start, end).split('/');
}

function refMatchVariant(
  variant: RefSegment[],
  segments: string[],
  isMiddleware: boolean,
): { params: ParamsDictionary; prefixSegmentCount: number } | null {
  const params: ParamsDictionary = {};
  let segIdx = 0;

  for (let i = 0; i < variant.length; i++) {
    const spec = variant[i];
    if (segIdx >= segments.length) {
      return null;
    }
    const raw = segments[segIdx];
    if (spec.kind === 'static') {
      if (raw !== spec.value) {
        return null;
      }
      segIdx++;
    } else if (spec.kind === 'param') {
      if (raw === '') {
        return null;
      }
      params[spec.name] = raw;
      segIdx++;
    } else if (spec.kind === 'pattern') {
      const m = spec.regex.exec(raw);
      if (!m) {
        return null;
      }
      for (let j = 0; j < spec.paramNames.length; j++) {
        params[spec.paramNames[j]] = m[j + 1];
      }
      segIdx++;
    } else {
      // wildcard consumes 1+ remaining segments
      params[spec.name] = segments.slice(segIdx);
      segIdx = segments.length;
    }
  }
  if (!isMiddleware && segIdx !== segments.length) {
    return null;
  }
  return { params, prefixSegmentCount: isMiddleware ? segIdx : 0 };
}

function refDecodeSegment(raw: string): string {
  if (!raw.includes('%')) {
    return raw;
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    const err = new URIError(`Failed to decode param '${raw}'`) as URIError & {
      status: number;
      expose: boolean;
    };
    err.status = 400;
    err.expose = true;
    throw err;
  }
}

function refDecodeParams(rawParams: ParamsDictionary): ParamsDictionary {
  const decoded: ParamsDictionary = {};

  for (const [k, v] of Object.entries(rawParams)) {
    decoded[k] = Array.isArray(v)
      ? v.map(refDecodeSegment)
      : refDecodeSegment(v);
  }
  return decoded;
}

const REF_ROUTE_BASE = Symbol('ref.routeBase');

class LinearReferenceRouter {
  private layers: RefLayer[] = [];

  addMiddleware(path: string, handlers: MiddlewareHandler[]) {
    if (handlers.length === 0) {
      return;
    }
    const variants =
      path === '' || path === '/'
        ? [[]]
        : expandPathTokens(parsePath(path)).map(refCompileVariant);
    const mountPath =
      path === '' || path === '/' ? '' : path.replace(/\/+$/, '');
    this.layers.push({
      kind: 'middleware',
      path,
      mountPath,
      variants,
      handlers: [...handlers],
    });
  }

  addRoute(method: string, path: string, handlers: MiddlewareHandler[]) {
    if (handlers.length === 0) {
      return;
    }
    const variants = expandPathTokens(parsePath(path)).map(refCompileVariant);
    this.layers.push({
      kind: 'route',
      method: method.toUpperCase(),
      path,
      variants,
      handlers: [...handlers],
    });
  }

  handle(req: Request, res: Response, outerNext?: NextFunction): void {
    const reqWithBase = req as Request & { [REF_ROUTE_BASE]?: string };
    const pathname = extractPathname(req.url);
    req.path = pathname;
    const segments = refSplitPathname(pathname);

    const savedBaseUrl = req.baseUrl;
    const savedRouteBase = reqWithBase[REF_ROUTE_BASE] ?? '';
    const savedUrl = req.url;
    const savedPath = req.path;
    const savedParams = req.params;

    // Linear scan in registration order
    const matched: {
      layer: RefLayer;
      params: ParamsDictionary;
      prefixSegmentCount: number;
    }[] = [];

    for (const layer of this.layers) {
      for (const variant of layer.variants) {
        const hit = refMatchVariant(
          variant,
          segments,
          layer.kind === 'middleware',
        );
        if (hit) {
          matched.push({ layer, ...hit });
          break;
        }
      }
    }

    let idx = 0;
    const dispatch = (err?: unknown): void => {
      if (idx >= matched.length) {
        req.baseUrl = savedBaseUrl;
        reqWithBase[REF_ROUTE_BASE] = savedRouteBase;
        req.url = savedUrl;
        req.path = savedPath;
        req.params = savedParams;
        if (outerNext) {
          outerNext(err);
          return;
        }
        if (!res.writableEnded) {
          if (err != null) {
            const candidate = err as { status?: number; statusCode?: number };
            const rawStatus = candidate.status ?? candidate.statusCode;
            const status =
              typeof rawStatus === 'number' &&
              Number.isInteger(rawStatus) &&
              rawStatus >= 400 &&
              rawStatus <= 599
                ? rawStatus
                : 500;
            res.status(status).end();
          } else {
            res.status(404).end();
          }
        }
        return;
      }

      const entry = matched[idx++];
      const { layer } = entry;

      if (layer.kind === 'route') {
        if (err != null) {
          dispatch(err);
          return;
        }
        const currentMethod = req.method.toUpperCase();
        if (
          layer.method !== '*' &&
          layer.method !== currentMethod &&
          !(currentMethod === 'HEAD' && layer.method === 'GET')
        ) {
          dispatch();
          return;
        }
      }

      const prevUrl = req.url;
      const prevBaseUrl = req.baseUrl;
      const prevRouteBase = reqWithBase[REF_ROUTE_BASE] ?? '';
      const prevPath = req.path;
      const prevParams = req.params;

      if (Object.keys(entry.params).length > 0) {
        try {
          req.params = { ...prevParams, ...refDecodeParams(entry.params) };
        } catch (decodeErr) {
          if (err == null) {
            req.params = prevParams;
            dispatch(decodeErr);
            return;
          }
          req.params = { ...prevParams, ...entry.params };
        }
      } else if (layer.kind === 'route') {
        req.params = { ...prevParams };
      }

      if (layer.kind === 'middleware' && entry.prefixSegmentCount > 0) {
        const matchedPrefix = `/${segments.slice(0, entry.prefixSegmentCount).join('/')}`;
        const qIdx = prevUrl.indexOf('?');
        const rawPath = qIdx === -1 ? prevUrl : prevUrl.slice(0, qIdx);
        const query = qIdx === -1 ? '' : prevUrl.slice(qIdx);
        let rest = rawPath.slice(matchedPrefix.length);
        if (!rest || rest.charCodeAt(0) !== 47) {
          rest = `/${rest}`;
        }
        const strippedUrl = `${rest}${query}`;
        req.baseUrl = `${prevBaseUrl}${matchedPrefix}`;
        reqWithBase[REF_ROUTE_BASE] = `${prevRouteBase}${layer.mountPath!}`;
        req.url = strippedUrl;
        req.path = extractPathname(strippedUrl);
      }

      if (layer.kind === 'route') {
        const fullPath = `${reqWithBase[REF_ROUTE_BASE] ?? ''}${layer.path}`;
        req.route = { path: layer.path, fullPath };
      }

      let hIdx = 0;
      const stepHandler = (hErr?: unknown): void => {
        if (hIdx >= layer.handlers.length) {
          req.url = prevUrl;
          req.baseUrl = prevBaseUrl;
          reqWithBase[REF_ROUTE_BASE] = prevRouteBase;
          req.path = prevPath;
          req.params = prevParams;
          dispatch(hErr);
          return;
        }
        const handler = layer.handlers[hIdx++];
        const isErrH = handler.length === 4;
        if (hErr != null && !isErrH) {
          stepHandler(hErr);
          return;
        }
        if (hErr == null && isErrH) {
          stepHandler();
          return;
        }
        try {
          if (isErrH) {
            (
              handler as (
                e: unknown,
                q: Request,
                s: Response,
                n: NextFunction,
              ) => void
            )(hErr, req, res, stepHandler);
          } else {
            (handler as (q: Request, s: Response, n: NextFunction) => void)(
              req,
              res,
              stepHandler,
            );
          }
        } catch (syncErr) {
          stepHandler(syncErr);
        }
      };

      stepHandler(err);
    };

    dispatch();
  }
}

// ---------------------------------------------------------------------------
// Minimal fake req / res for synchronous in-memory dispatch
// ---------------------------------------------------------------------------

function createMockReqRes(method: string, url: string) {
  const headers: Record<string, string> = {};
  const rawReq = {
    method,
    url,
    headers: {},
    socket: { remoteAddress: '127.0.0.1' },
  } as unknown as IncomingMessage;

  let statusCode = 200;
  let ended = false;
  const rawRes = {
    get statusCode() {
      return statusCode;
    },
    set statusCode(code: number) {
      statusCode = code;
    },
    get headersSent() {
      return ended;
    },
    get writableEnded() {
      return ended;
    },
    setHeader(name: string, value: string | number) {
      headers[name.toLowerCase()] = String(value);
      return this;
    },
    getHeader(name: string) {
      return headers[name.toLowerCase()];
    },
    end() {
      ended = true;
      return this;
    },
  } as unknown as ServerResponse;

  return { rawReq, rawRes, getStatus: () => statusCode };
}

// ---------------------------------------------------------------------------
// Arbitrary generators for router topologies and HTTP requests
// ---------------------------------------------------------------------------

type HandlerBehavior =
  | { kind: 'pass' }
  | { kind: 'respond'; status: number }
  | { kind: 'throw'; status: number; message: string }
  | { kind: 'error-pass' }
  | { kind: 'error-recover' }
  | { kind: 'error-respond'; status: number };

interface LayerSpec {
  id: string;
  kind: 'route' | 'middleware' | 'subrouter';
  method: string;
  path: string;
  behavior: HandlerBehavior;
  children?: LayerSpec[];
}

const staticWordArb = fc.constantFrom(
  'api',
  'v1',
  'users',
  'posts',
  'files',
  'orgs',
  'health',
  'items',
);

const paramNameArb = fc.constantFrom('id', 'org', 'userId', 'item', 'slug');

const segmentSpecArb = fc.oneof(
  { weight: 4, arbitrary: staticWordArb },
  { weight: 3, arbitrary: paramNameArb.map((n) => `:${n}`) },
  {
    weight: 2,
    arbitrary: fc.constantFrom(':file.:ext', 'v:major-:minor', ':name.json'),
  },
);

const routePathArb = fc.oneof(
  { weight: 1, arbitrary: fc.constant('/') },
  {
    weight: 5,
    arbitrary: fc
      .array(segmentSpecArb, { minLength: 1, maxLength: 3 })
      .map((segs) => `/${segs.join('/')}`),
  },
  {
    weight: 2,
    arbitrary: fc
      .tuple(staticWordArb, paramNameArb)
      .map(([a, b]) => `/${a}{/:${b}}`),
  },
  {
    weight: 2,
    arbitrary: fc.oneof(
      staticWordArb.map((a) => `/${a}/*rest`),
      staticWordArb.map((a) => `/${a}/{*rest}`),
      fc.constant('/*rest'),
      fc.constant('/{*rest}'),
    ),
  },
);

const middlewarePathArb = fc.oneof(
  { weight: 2, arbitrary: fc.constant('/') },
  { weight: 1, arbitrary: fc.constant('') },
  {
    weight: 4,
    arbitrary: fc
      .array(
        fc.oneof(
          staticWordArb,
          paramNameArb.map((n) => `:${n}`),
        ),
        { minLength: 1, maxLength: 2 },
      )
      .map((segs) => `/${segs.join('/')}`),
  },
  {
    weight: 1,
    arbitrary: fc
      .tuple(staticWordArb, paramNameArb)
      .map(([a, b]) => `/${a}{/:${b}}`),
  },
);

const behaviorArb: fc.Arbitrary<HandlerBehavior> = fc.oneof(
  { weight: 5, arbitrary: fc.constant({ kind: 'pass' as const }) },
  {
    weight: 2,
    arbitrary: fc
      .constantFrom(200, 201, 204)
      .map((status) => ({ kind: 'respond' as const, status })),
  },
  {
    weight: 2,
    arbitrary: fc.constantFrom(400, 403, 500).map((status) => ({
      kind: 'throw' as const,
      status,
      message: `err-${status}`,
    })),
  },
  { weight: 2, arbitrary: fc.constant({ kind: 'error-pass' as const }) },
  { weight: 2, arbitrary: fc.constant({ kind: 'error-recover' as const }) },
  {
    weight: 1,
    arbitrary: fc
      .constantFrom(422, 502)
      .map((status) => ({ kind: 'error-respond' as const, status })),
  },
);

const routeMethodArb = fc.constantFrom('GET', 'POST', 'HEAD', 'DELETE', '*');
const reqMethodArb = fc.constantFrom('GET', 'POST', 'HEAD', 'DELETE');

const leafLayerArb: fc.Arbitrary<LayerSpec> = fc
  .tuple(
    fc.constantFrom<'route' | 'middleware'>('route', 'middleware'),
    routeMethodArb,
    routePathArb,
    middlewarePathArb,
    behaviorArb,
  )
  .map(([kind, method, rPath, mPath, behavior]) => ({
    id: '',
    kind,
    method,
    path: kind === 'route' ? rPath : mPath,
    behavior,
  }));

const topLayerArb: fc.Arbitrary<LayerSpec> = fc.oneof(
  { weight: 4, arbitrary: leafLayerArb },
  {
    weight: 2,
    arbitrary: fc
      .tuple(
        middlewarePathArb,
        fc.array(leafLayerArb, { minLength: 1, maxLength: 4 }),
      )
      .map(([path, children]) => ({
        id: '',
        kind: 'subrouter' as const,
        method: '*',
        path,
        behavior: { kind: 'pass' as const },
        children,
      })),
  },
);

const reqSegmentArb = fc.oneof(
  { weight: 4, arbitrary: staticWordArb },
  {
    weight: 3,
    arbitrary: fc.constantFrom(
      '42',
      'foo',
      'report.pdf',
      'v1-2',
      'a.b.c',
      'foo.json',
    ),
  },
  {
    weight: 2,
    arbitrary: fc.constantFrom('hello%20world', 'a%2Fb', 'caf%C3%A9'),
  },
  { weight: 1, arbitrary: fc.constantFrom('%ZZ', '%E0%A4%A', '%2') },
  { weight: 1, arbitrary: fc.constant('') },
);

const reqUrlArb = fc
  .tuple(
    fc.array(reqSegmentArb, { minLength: 0, maxLength: 4 }),
    fc.constantFrom('', '/', '//'),
    fc.constantFrom('', '?x=1', '?a=1&b=2'),
  )
  .map(([segs, trailing, query]) => {
    const base = segs.length === 0 ? '/' : `/${segs.join('/')}`;
    const fullPath =
      base === '/' && trailing === '/' ? '/' : `${base}${trailing}`;
    return `${fullPath}${query}`;
  });

function makeHandler(
  id: string,
  behavior: HandlerBehavior,
  events: TraceEvent[],
): MiddlewareHandler {
  const record = (req: Request, err: unknown, isErrorHandler: boolean) => {
    const { status, message } = extractErrInfo(err);
    events.push({
      id,
      isErrorHandler,
      errStatus: status,
      errMessage: message,
      params: cloneParams(req.params),
      baseUrl: req.baseUrl,
      url: req.url,
      path: req.path,
      routePath: req.route?.path ?? null,
      routeFullPath: req.route?.fullPath ?? null,
    });
  };

  if (
    behavior.kind === 'error-pass' ||
    behavior.kind === 'error-recover' ||
    behavior.kind === 'error-respond'
  ) {
    return (err: unknown, req: Request, res: Response, next: NextFunction) => {
      record(req, err, true);
      if (behavior.kind === 'error-pass') {
        next(err);
      } else if (behavior.kind === 'error-recover') {
        next();
      } else {
        res.status(behavior.status).end();
      }
    };
  }

  return (req: Request, res: Response, next: NextFunction) => {
    record(req, null, false);
    if (behavior.kind === 'pass') {
      next();
    } else if (behavior.kind === 'respond') {
      res.status(behavior.status).end();
    } else {
      const err = new Error(behavior.message) as Error & { status: number };
      err.status = behavior.status;
      next(err);
    }
  };
}

function buildAndRun(
  specs: LayerSpec[],
  method: string,
  url: string,
): { trie: DispatchResult; ref: DispatchResult } {
  const numberedSpecs = specs.map((spec, i) => ({
    ...spec,
    id: `L${i}`,
    children: spec.children?.map((c, j) => ({ ...c, id: `L${i}.C${j}` })),
  }));

  const dummyApp = {} as Application;

  // 1. Run TrieRouter
  const trieEvents: TraceEvent[] = [];
  const trieRouter = new TrieRouter();

  for (const spec of numberedSpecs) {
    if (spec.kind === 'subrouter') {
      const sub = new TrieRouter();

      for (const child of spec.children ?? []) {
        const h = makeHandler(child.id, child.behavior, trieEvents);
        if (child.kind === 'route') {
          sub.addRoute(child.method, child.path, [h]);
        } else {
          sub.addMiddleware(child.path, [h]);
        }
      }
      trieRouter.addMiddleware(spec.path, [
        (req: Request, res: Response, next: NextFunction) =>
          sub.handle(req, res, dummyApp, next),
      ]);
    } else {
      const h = makeHandler(spec.id, spec.behavior, trieEvents);
      if (spec.kind === 'route') {
        trieRouter.addRoute(spec.method, spec.path, [h]);
      } else {
        trieRouter.addMiddleware(spec.path, [h]);
      }
    }
  }

  const trieMock = createMockReqRes(method, url);
  let trieOuterErr: unknown = null;
  let trieRestored: DispatchResult['restored'] = null;
  trieRouter.handle(
    trieMock.rawReq,
    trieMock.rawRes,
    dummyApp,
    (err?: unknown) => {
      trieOuterErr = err ?? null;
      const req = trieMock.rawReq as Request;
      trieRestored = {
        baseUrl: req.baseUrl,
        url: req.url,
        path: req.path,
        params: cloneParams(req.params),
      };
      if (!trieMock.rawRes.writableEnded) {
        if (err != null) {
          const info = extractErrInfo(err);
          trieMock.rawRes.statusCode =
            info.status != null && info.status >= 400 && info.status <= 599
              ? info.status
              : 500;
        } else {
          trieMock.rawRes.statusCode = 404;
        }
        trieMock.rawRes.end();
      }
    },
  );
  const trieErrInfo = extractErrInfo(trieOuterErr);

  // 2. Run LinearReferenceRouter
  const refEvents: TraceEvent[] = [];
  const refRouter = new LinearReferenceRouter();

  for (const spec of numberedSpecs) {
    if (spec.kind === 'subrouter') {
      const sub = new LinearReferenceRouter();

      for (const child of spec.children ?? []) {
        const h = makeHandler(child.id, child.behavior, refEvents);
        if (child.kind === 'route') {
          sub.addRoute(child.method, child.path, [h]);
        } else {
          sub.addMiddleware(child.path, [h]);
        }
      }
      refRouter.addMiddleware(spec.path, [
        (req: Request, res: Response, next: NextFunction) =>
          sub.handle(req, res, next),
      ]);
    } else {
      const h = makeHandler(spec.id, spec.behavior, refEvents);
      if (spec.kind === 'route') {
        refRouter.addRoute(spec.method, spec.path, [h]);
      } else {
        refRouter.addMiddleware(spec.path, [h]);
      }
    }
  }

  const refMock = createMockReqRes(method, url);
  const refReq = Object.assign(refMock.rawReq, {
    baseUrl: '',
    originalUrl: url,
    path: extractPathname(url),
    params: {} as ParamsDictionary,
  }) as Request;
  const refRes = Object.assign(refMock.rawRes, {
    status(code: number) {
      refMock.rawRes.statusCode = code;
      return refRes;
    },
  }) as Response;
  let refOuterErr: unknown = null;
  let refRestored: DispatchResult['restored'] = null;
  refRouter.handle(refReq, refRes, (err?: unknown) => {
    refOuterErr = err ?? null;
    refRestored = {
      baseUrl: refReq.baseUrl,
      url: refReq.url,
      path: refReq.path,
      params: cloneParams(refReq.params),
    };
    if (!refRes.writableEnded) {
      if (err != null) {
        const info = extractErrInfo(err);
        refRes.statusCode =
          info.status != null && info.status >= 400 && info.status <= 599
            ? info.status
            : 500;
      } else {
        refRes.statusCode = 404;
      }
      refRes.end();
    }
  });
  const refErrInfo = extractErrInfo(refOuterErr);

  return {
    trie: {
      events: trieEvents,
      finalStatus: trieMock.getStatus(),
      finalErrStatus: trieErrInfo.status,
      finalErrMessage: trieErrInfo.message,
      restored: trieRestored,
    },
    ref: {
      events: refEvents,
      finalStatus: refMock.getStatus(),
      finalErrStatus: refErrInfo.status,
      finalErrMessage: refErrInfo.message,
      restored: refRestored,
    },
  };
}

describe('TrieRouter differential & property-based tests', () => {
  test('observationally equivalent to linear matcher', async () => {
    await fc.assert(
      fc.property(
        fc.array(topLayerArb, { minLength: 1, maxLength: 8 }),
        reqMethodArb,
        reqUrlArb,
        (specs, method, url) => {
          const { trie, ref } = buildAndRun(specs, method, url);

          expect(trie.events).toEqual(ref.events);
          expect(trie.finalStatus).toBe(ref.finalStatus);
          expect(trie.finalErrStatus).toBe(ref.finalErrStatus);
          expect(trie.finalErrMessage).toBe(ref.finalErrMessage);

          // Complete restoration of req.* when dispatch exits the router
          if (trie.restored !== null) {
            expect(trie.restored).toEqual({
              baseUrl: '',
              url,
              path: extractPathname(url),
              params: {},
            });
          }

          expect(trie.restored).toEqual(ref.restored);
        },
      ),
      { numRuns: 200 },
    );
  });

  test.each([
    [
      '/orgs/:org',
      '/orgs/a%2Fb//items?q=/a?b',
      '/orgs/a%2Fb',
      '//items?q=/a?b',
      '//items',
    ],
    ['/api/v1', '/api/v1?next=/a', '/api/v1', '/?next=/a', '/'],
    ['/files/*path', '/files/a//b/?x', '/files/a//b', '/?x', '/'],
    ['/api/v1', 'api/v1?x', '/api/v1', '/?x', '/'],
  ])(
    'keeps the raw prefix and query when mounting %s on %s',
    (mount, url, baseUrl, rest, path) => {
      const router = new TrieRouter();
      const events: TraceEvent[] = [];
      router.addMiddleware(mount, [
        makeHandler('mount', { kind: 'pass' }, events),
      ]);
      const { rawReq, rawRes } = createMockReqRes('GET', url);

      router.handle(rawReq, rawRes, {} as Application);

      expect(events[0]).toMatchObject({ baseUrl, url: rest, path });
    },
  );

  test('a mount takes its prefix from the URL without joining segments', () => {
    const router = new TrieRouter();
    const events: TraceEvent[] = [];
    router.addMiddleware('/api/v1', [
      makeHandler('api', { kind: 'pass' }, events),
    ]);
    const { rawReq, rawRes } = createMockReqRes('GET', '/api/v1/cabins?page=2');
    const join = vi.spyOn(Array.prototype, 'join');

    router.handle(rawReq, rawRes, {} as Application);
    const joins = join.mock.calls.filter(([separator]) => separator === '/');
    join.mockRestore();

    expect(events[0]).toMatchObject({
      baseUrl: '/api/v1',
      url: '/cabins?page=2',
    });
    expect(joins).toHaveLength(0);
  });

  test('decodes params without building key-value pairs', () => {
    const router = new TrieRouter();
    let params: ParamsDictionary | undefined;
    router.addRoute('GET', '/:org/:id', [
      (req: Request) => {
        params = req.params;
      },
    ]);
    const { rawReq, rawRes } = createMockReqRes('GET', '/a%2Fb/42');
    const entries = vi.spyOn(Object, 'entries');

    router.handle(rawReq, rawRes, {} as Application);
    const calls = entries.mock.calls.filter(([obj]) =>
      Object.hasOwn(obj, 'org'),
    );
    entries.mockRestore();

    expect(params).toEqual({ org: 'a/b', id: '42' });
    expect(calls).toHaveLength(0);
  });

  test('each matching route gets its own decoded params and wildcard', () => {
    const router = new TrieRouter();
    const events: TraceEvent[] = [];
    router.addRoute('GET', '/:org/*path', [
      (req: Request, _res: Response, next: NextFunction) => {
        req.params.extra = 'first';
        if (Array.isArray(req.params.path)) {
          req.params.path.push('changed');
        }
        next();
      },
    ]);
    router.addRoute('GET', '/:org/*path', [
      makeHandler('second', { kind: 'pass' }, events),
    ]);
    const { rawReq, rawRes } = createMockReqRes('GET', '/a%2Fb/c%252Fd/e');

    router.handle(rawReq, rawRes, {} as Application);

    expect(events[0].params).toEqual({ org: 'a/b', path: ['c%2Fd', 'e'] });
  });

  test('a wildcard named __proto__ leaves the params prototype alone', () => {
    const router = new TrieRouter();
    let params: ParamsDictionary | undefined;
    router.addRoute('GET', '/:org/*__proto__', [
      (req: Request) => {
        params = req.params;
      },
    ]);
    const { rawReq, rawRes } = createMockReqRes('GET', '/a%2Fb/c/d');

    router.handle(rawReq, rawRes, {} as Application);

    expect(Object.getPrototypeOf(params!)).toBe(Object.prototype);
    expect(params).toEqual({ org: 'a/b' });
  });

  test('overlapping path variants match once per registration in order', () => {
    const router = new TrieRouter();
    const events: TraceEvent[] = [];
    const route = makeHandler('route', { kind: 'pass' }, events);
    const middleware = makeHandler('middleware', { kind: 'pass' }, events);
    router.addRoute('GET', '/files{/:folder}/*path', [route]);
    router.addMiddleware('/files{/:folder}', [middleware]);
    router.addRoute('GET', '/files{/:folder}/*path', [route]);

    const { rawReq, rawRes } = createMockReqRes('GET', '/files/a/b');
    router.handle(rawReq, rawRes, {} as Application);

    expect(
      events.map(({ id, params, baseUrl }) => ({ id, params, baseUrl })),
    ).toEqual([
      { id: 'route', params: { folder: 'a', path: ['b'] }, baseUrl: '' },
      { id: 'middleware', params: {}, baseUrl: '/files' },
      { id: 'route', params: { folder: 'a', path: ['b'] }, baseUrl: '' },
    ]);
  });

  test('partial-segment patterns match lazy regex semantics without backtracking', async () => {
    const literalArb = fc.stringMatching(/^[a-z.-]{0,3}$/);
    const segmentArb = fc.stringMatching(/^[a-z0-9.-]{0,20}$/);

    await fc.assert(
      fc.property(
        fc.array(literalArb, { minLength: 2, maxLength: 5 }),
        segmentArb,
        (literals, segment) => {
          // Build pattern like /lit0:p0lit1:p1...litK
          let pattern = '/';
          const paramNames: string[] = [];

          for (let i = 0; i < literals.length; i++) {
            pattern += literals[i];
            if (i < literals.length - 1) {
              const name = `p${i}`;
              paramNames.push(name);
              pattern += `:"${name}"`;
            }
          }

          // Reference lazy regex
          let regexSource = '^';

          for (let i = 0; i < literals.length; i++) {
            regexSource += escapeRegex(literals[i]);
            if (i < literals.length - 1) {
              regexSource += '(.+?)';
            }
          }
          regexSource += '$';
          const refMatch = new RegExp(regexSource).exec(segment);

          const router = new TrieRouter();
          let captured: ParamsDictionary | null = null;
          router.addRoute('GET', pattern, [
            (req: Request, res: Response) => {
              captured = cloneParams(req.params);
              res.status(200).end();
            },
          ]);

          const { rawReq, rawRes } = createMockReqRes('GET', `/${segment}`);
          router.handle(rawReq, rawRes, {} as Application);

          if (segment === '') {
            // Empty segment is stripped to [] by splitPathname
            expect(captured).toBeNull();
          } else if (refMatch) {
            const expected: ParamsDictionary = {};

            for (let i = 0; i < paramNames.length; i++) {
              expected[paramNames[i]] = refMatch[i + 1];
            }

            expect(captured).toEqual(expected);
          } else {
            expect(captured).toBeNull();
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  test('adjacent params without separator match deterministically', () => {
    const router = new TrieRouter();
    let captured: ParamsDictionary | null = null;
    router.addRoute('GET', '/:a:b', [
      (req: Request, res: Response) => {
        captured = cloneParams(req.params);
        res.status(200).end();
      },
    ]);

    const hit = createMockReqRes('GET', '/xyz');
    router.handle(hit.rawReq, hit.rawRes, {} as Application);

    expect(hit.getStatus()).toBe(200);
    expect(captured).toEqual({ a: 'x', b: 'yz' });

    captured = null;
    const tooShort = createMockReqRes('GET', '/x');
    router.handle(tooShort.rawReq, tooShort.rawRes, {} as Application);

    expect(tooShort.getStatus()).toBe(404);
    expect(captured).toBeNull();
  });

  test('a partial-segment pattern needs a value for its param', () => {
    const router = new TrieRouter();
    router.addRoute('GET', '/v:version', [
      (_req: Request, res: Response) => {
        res.status(200).end();
      },
    ]);

    const hit = createMockReqRes('GET', '/v1');
    router.handle(hit.rawReq, hit.rawRes, {} as Application);

    expect(hit.getStatus()).toBe(200);

    // Starts and ends with the literals, with nothing left for the param.
    // Only the property tests found this now and then, so coverage varied.
    const empty = createMockReqRes('GET', '/v');
    router.handle(empty.rawReq, empty.rawRes, {} as Application);

    expect(empty.getStatus()).toBe(404);
  });

  test('pathological partial-segment inputs do not catastrophically backtrack', () => {
    const router = new TrieRouter();
    router.addRoute('GET', '/:a-:b-:c-:d-:e-:f-:g-:h-end', [
      (_req: Request, res: Response) => {
        res.status(200).end();
      },
    ]);

    // Guards against regressing to a backtracking (.+?) regex (exponential on mismatch)
    const regexBacktrackInput = `/${'x-'.repeat(200)}no`;
    const backtrackStart = performance.now();
    const backtrackMiss = createMockReqRes('GET', regexBacktrackInput);
    router.handle(
      backtrackMiss.rawReq,
      backtrackMiss.rawRes,
      {} as Application,
    );

    expect(backtrackMiss.getStatus()).toBe(404);
    expect(performance.now() - backtrackStart).toBeLessThan(1000);

    // Passes endsWith('-end') with only 5 of 7 inner separators, so the separator
    // loop scans the long run and fails inside the loop (idx + sep.length >= end)
    const loopMissInput = `/${'x-'.repeat(5)}${'x'.repeat(5000)}-end`;
    const loopMissStart = performance.now();
    const loopMiss = createMockReqRes('GET', loopMissInput);
    router.handle(loopMiss.rawReq, loopMiss.rawRes, {} as Application);

    expect(loopMiss.getStatus()).toBe(404);
    expect(performance.now() - loopMissStart).toBeLessThan(1000);

    // Passes endsWith('-end') and matches all 8 params through the separator loop
    const hitInput = `/${'x-'.repeat(200)}end`;
    const hitStart = performance.now();
    const hit = createMockReqRes('GET', hitInput);
    router.handle(hit.rawReq, hit.rawRes, {} as Application);

    expect(hit.getStatus()).toBe(200);
    expect(performance.now() - hitStart).toBeLessThan(1000);
  });

  test('expandPathTokens caps unbounded optional group expansion', () => {
    // 10 groups = 2^10 = 1024 variants (at the limit, succeeds)
    const atLimit = '/{a}{b}{c}{d}{e}{f}{g}{h}{i}{j}';

    expect(expandPathTokens(parsePath(atLimit))).toHaveLength(
      MAX_PATH_VARIANTS,
    );

    // 11 groups = 2^11 = 2048 > MAX_PATH_VARIANTS (throws RangeError immediately)
    const overLimit = `${atLimit}{k}`;

    expect(() => expandPathTokens(parsePath(overLimit))).toThrow(RangeError);

    // Router errors include the offending path
    const guardedRouter = new TrieRouter();

    expect(() => guardedRouter.addRoute('GET', overLimit, [() => {}])).toThrow(
      new RegExp(`Path ".*".*${MAX_PATH_VARIANTS}`),
    );

    // 30 groups would be 2^30 = 1B variants without the guard
    const pathological = `/${'{a}'.repeat(30)}`;
    const start = performance.now();

    expect(() => expandPathTokens(parsePath(pathological))).toThrow(RangeError);
    expect(performance.now() - start).toBeLessThan(1000);

    // Inline optional text group `/{a}b` compiles to static segments without error
    const router = new TrieRouter();
    router.addRoute('GET', '/{a}b', [
      (_req: Request, res: Response) => {
        res.status(200).end();
      },
    ]);
    for (const target of ['/b', '/ab']) {
      const { rawReq, rawRes, getStatus } = createMockReqRes('GET', target);
      router.handle(rawReq, rawRes, {} as Application);

      expect(getStatus()).toBe(200);
    }
  });
});
