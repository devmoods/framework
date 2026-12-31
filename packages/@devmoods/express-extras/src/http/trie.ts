import * as diagnosticsChannel from 'node:diagnostics_channel';
import {
  STATUS_CODES,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';

import { expandPathTokens, parsePath, type FlatPathToken } from './path.js';
import { enhanceRequest, extractPathname } from './request.js';
import { enhanceResponse } from './response.js';
import { compileTrustProxy } from './trustProxy.js';
import {
  type Application,
  type MiddlewareHandler,
  type NextFunction,
  type ParamsDictionary,
  type Request,
  type Response,
  type TrustProxyFn,
  type TrustProxyOption,
} from './types.js';

import { hideTemporaryTokens } from '../auth/temporaryToken.js';
import { parentStores } from '../subrequest.js';

const ROUTE_BASE = Symbol('devmoods.routeBase');

export interface RouteMatchEvent {
  method: string;
  route: string;
  req: Request;
}

/**
 * Published whenever a route matches a request. Observability integrations
 * (such as `@devmoods/sentry`) can subscribe to set low-cardinality span names
 * without coupling the HTTP router to any telemetry SDK.
 */
export const routeChannel = diagnosticsChannel.channel('devmoods:http:route');

interface Layer {
  order: number;
  hasVariants: boolean;
  handlers: MiddlewareHandler[];
  isMiddleware: boolean;
  /** Uppercase HTTP method (e.g. `GET`, `POST`, `*`) for route layers. */
  method?: string;
  /** Original mount pattern (e.g. `/api/v1/users/:userId`) for prefix middleware. */
  mountPath?: string;
  /** Original route pattern (e.g. `/users/:id`) for `req.route.path` and metrics. */
  routePath?: string;
}

interface PatternEdge {
  literals: string[];
  paramNames: string[];
  node: TrieNode;
}

interface TrieNode {
  static: Map<string, TrieNode>;
  params?: Map<string, TrieNode>;
  wildcards?: Map<string, TrieNode>;
  patterns?: PatternEdge[];
  middlewares: Layer[];
  routes: Layer[];
}

function createNode(): TrieNode {
  return {
    static: new Map(),
    middlewares: [],
    routes: [],
  };
}

type SegmentSpec =
  | { kind: 'static'; value: string }
  | { kind: 'param'; name: string }
  | { kind: 'wildcard'; name: string }
  | { kind: 'pattern'; literals: string[]; paramNames: string[] };

/**
 * Linear-time matcher for partial-segment patterns like `/:file.:ext`.
 * Equivalent to `^lit0(.+?)lit1...(.+?)litK$` without regex backtracking.
 */
function matchSegmentPattern(
  segment: string,
  literals: string[],
): string[] | null {
  const first = literals[0];
  if (!segment.startsWith(first)) {
    return null;
  }
  const last = literals[literals.length - 1];
  if (!segment.endsWith(last)) {
    return null;
  }
  let pos = first.length;
  const end = segment.length - last.length;
  if (pos >= end) {
    return null;
  }

  const values: string[] = [];

  for (let i = 1; i < literals.length - 1; i++) {
    const sep = literals[i];
    const idx = sep.length === 0 ? pos + 1 : segment.indexOf(sep, pos + 1);
    if (idx === -1 || idx + sep.length >= end) {
      return null;
    }
    values.push(segment.slice(pos, idx));
    pos = idx + sep.length;
  }
  values.push(segment.slice(pos, end));
  return values;
}

/**
 * Convert a flat token list (no `{...}` groups) into slash-separated segment specs.
 */
function compileVariantSegments(tokens: FlatPathToken[]): SegmentSpec[] {
  const segmentTokenGroups: FlatPathToken[][] = [];
  let current: FlatPathToken[] = [];

  const pushCurrent = () => {
    if (current.length > 0) {
      segmentTokenGroups.push(current);
      current = [];
    }
  };

  for (const token of tokens) {
    if (token.type !== 'text') {
      current.push(token);
      continue;
    }

    const parts = token.value.split('/');

    for (let i = 0; i < parts.length; i++) {
      if (i > 0) {
        pushCurrent();
      }
      if (parts[i]) {
        current.push({ type: 'text', value: parts[i] });
      }
    }
  }
  pushCurrent();

  return segmentTokenGroups.map((group): SegmentSpec => {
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

    // Partial-segment pattern such as `/:file.:ext`
    const paramNames: string[] = [];
    const literals: string[] = [''];

    for (const token of group) {
      if (token.type === 'text') {
        literals[literals.length - 1] += token.value;
      } else {
        paramNames.push(token.name);
        literals.push('');
      }
    }
    if (paramNames.length === 0) {
      return { kind: 'static', value: literals[0] };
    }
    return {
      kind: 'pattern',
      literals,
      paramNames,
    };
  });
}

/**
 * Split a pathname into segments. Like Express 5, at most one trailing slash
 * is ignored: `/b/` is `/b`, but `/b//` keeps an empty segment, which only a
 * wildcard matches.
 */
function splitPathname(pathname: string): string[] {
  /* v8 ignore next -- @preserve */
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

function decodeSegment(raw: string): string {
  if (!raw.includes('%')) {
    return raw;
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    // The message is logged too
    const shown = hideTemporaryTokens(raw);
    const err = new URIError(
      `Failed to decode param '${shown}'`,
    ) as URIError & {
      status: number;
      expose: boolean;
    };
    err.status = 400;
    err.expose = true;
    throw err;
  }
}

function decodeParams(
  prevParams: ParamsDictionary,
  rawParams: ParamsDictionary,
  keys: string[],
): ParamsDictionary {
  const params = { ...prevParams };
  // Assigning a wildcard named __proto__ can set the prototype. Keep that
  // assignment on a separate object and copy only its own properties.
  const decoded: ParamsDictionary = keys.includes('__proto__') ? {} : params;

  for (const key of keys) {
    const value = rawParams[key];
    decoded[key] = Array.isArray(value)
      ? value.map(decodeSegment)
      : decodeSegment(value);
  }
  return decoded === params ? params : { ...params, ...decoded };
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
interface MatchedLayer {
  layer: Layer;
  params: ParamsDictionary;
  /** Number of segments consumed by a prefix middleware (for URL stripping). */
  prefixSegmentCount: number;
}

function stripUrlPrefix(
  url: string,
  segments: string[],
  prefixSegmentCount: number,
  pathname: string,
): { matchedPrefix: string; strippedUrl: string } {
  // The segments are still encoded. Count one slash per segment.
  let end = 0;

  for (let i = 0; i < prefixSegmentCount; i++) {
    end += 1 + segments[i].length;
  }

  // Even for a URL without a leading slash, the prefix has one. Never
  // strip past the end of the path into the query.
  const matchedPrefix = pathname.startsWith('/')
    ? pathname.slice(0, end)
    : `/${pathname.slice(0, end - 1)}`;
  const rest = url.slice(Math.min(end, pathname.length));
  return {
    matchedPrefix,
    strippedUrl: rest.startsWith('/') ? rest : `/${rest}`,
  };
}

function invokeHandlers(
  handlers: MiddlewareHandler[],
  req: Request,
  res: Response,
  initialErr: unknown,
  done: NextFunction,
): void {
  let idx = 0;

  const step = (err?: unknown): void => {
    if (idx >= handlers.length) {
      done(err);
      return;
    }

    const handler = handlers[idx++];
    const isErrorHandler = handler.length === 4;

    if (err != null && !isErrorHandler) {
      step(err);
      return;
    }
    if (err == null && isErrorHandler) {
      step();
      return;
    }

    let called = false;
    const next: NextFunction = (nextErr?: unknown) => {
      if (called && nextErr == null) {
        return;
      }
      called = true;
      step(nextErr);
    };

    try {
      const result = isErrorHandler
        ? (
            handler as (
              e: any,
              q: Request,
              s: Response,
              n: NextFunction,
            ) => unknown
          )(err, req, res, next)
        : (handler as (q: Request, s: Response, n: NextFunction) => unknown)(
            req,
            res,
            next,
          );

      if (
        result != null &&
        typeof (result as PromiseLike<unknown>).then === 'function'
      ) {
        (result as PromiseLike<unknown>).then(undefined, (asyncErr) => {
          next(asyncErr);
        });
      }
    } catch (syncErr) {
      next(syncErr);
    }
  };

  step(initialErr);
}

export class TrieRouter {
  private root: TrieNode = createNode();
  private nextOrder = 0;
  private trustProxyOption: TrustProxyOption = false;
  private trustProxyFn: TrustProxyFn = compileTrustProxy(false);

  get trustProxy(): TrustProxyOption {
    return this.trustProxyOption;
  }

  setTrustProxy(option: TrustProxyOption) {
    this.trustProxyOption = option;
    this.trustProxyFn = compileTrustProxy(option);
  }

  private getOrCreateNode(segments: SegmentSpec[]): TrieNode {
    let node = this.root;

    for (const seg of segments) {
      if (seg.kind === 'static') {
        let next = node.static.get(seg.value);
        if (!next) {
          next = createNode();
          node.static.set(seg.value, next);
        }
        node = next;
      } else if (seg.kind === 'param') {
        node.params ??= new Map();
        let next = node.params.get(seg.name);
        if (!next) {
          next = createNode();
          node.params.set(seg.name, next);
        }
        node = next;
      } else if (seg.kind === 'wildcard') {
        node.wildcards ??= new Map();
        let next = node.wildcards.get(seg.name);
        if (!next) {
          next = createNode();
          node.wildcards.set(seg.name, next);
        }
        node = next;
      } else {
        node.patterns ??= [];
        const existing = node.patterns.find(
          (p) =>
            p.literals.length === seg.literals.length &&
            p.literals.every((lit, i) => lit === seg.literals[i]) &&
            p.paramNames.length === seg.paramNames.length &&
            p.paramNames.every((name, i) => name === seg.paramNames[i]),
        );
        if (existing) {
          node = existing.node;
        } else {
          const next = createNode();
          node.patterns.push({
            literals: seg.literals,
            paramNames: seg.paramNames,
            node: next,
          });
          node = next;
        }
      }
    }
    return node;
  }

  addMiddleware(path: string, handlers: MiddlewareHandler[]) {
    if (handlers.length === 0) {
      return;
    }
    for (const handler of handlers) {
      if (typeof handler !== 'function') {
        throw new TypeError('argument handler must be a function');
      }
    }
    const variants =
      path === '' || path === '/'
        ? [[]]
        : expandPathTokens(parsePath(path), path).map(compileVariantSegments);

    const normalizedMount =
      path === '' || path === '/' ? '' : path.replace(/\/+$/, '');
    const layer: Layer = {
      order: this.nextOrder++,
      hasVariants: variants.length > 1,
      handlers: [...handlers],
      isMiddleware: true,
      mountPath: normalizedMount,
    };

    for (const segments of variants) {
      const node = this.getOrCreateNode(segments);
      node.middlewares.push(layer);
    }
  }

  addRoute(method: string, path: string, handlers: MiddlewareHandler[]) {
    if (handlers.length === 0) {
      return;
    }
    for (const handler of handlers) {
      if (typeof handler !== 'function') {
        throw new TypeError('argument handler must be a function');
      }
    }
    const upperMethod = method.toUpperCase();
    const variants = expandPathTokens(parsePath(path), path).map(
      compileVariantSegments,
    );

    const layer: Layer = {
      order: this.nextOrder++,
      hasVariants: variants.length > 1,
      handlers: [...handlers],
      isMiddleware: false,
      method: upperMethod,
      routePath: path,
    };

    for (const segments of variants) {
      const node = this.getOrCreateNode(segments);
      node.routes.push(layer);
    }
  }

  private match(segments: string[]): MatchedLayer[] {
    const matched: MatchedLayer[] = [];
    let seenOrders: Set<number> | undefined;

    const pushLayers = (
      layers: Layer[] | undefined,
      params: ParamsDictionary,
      prefixSegmentCount: number,
    ) => {
      if (!layers || layers.length === 0) {
        return;
      }
      for (const layer of layers) {
        // Only a path with optional parts can put the same layer in the trie twice.
        if (layer.hasVariants) {
          seenOrders ??= new Set();
          if (seenOrders.has(layer.order)) {
            continue;
          }
          seenOrders.add(layer.order);
        }
        matched.push({ layer, params, prefixSegmentCount });
      }
    };

    const visit = (node: TrieNode, index: number, params: ParamsDictionary) => {
      // Every prefix node's middleware runs for paths at or beneath it.
      pushLayers(node.middlewares, params, index);

      if (index === segments.length) {
        pushLayers(node.routes, params, 0);
        return;
      }

      const rawSegment = segments[index];

      // 1. Static match (O(1))
      const staticNext = node.static.get(rawSegment);
      if (staticNext) {
        visit(staticNext, index + 1, params);
      }

      // 2. Partial-segment patterns (e.g. /:file.:ext)
      if (node.patterns) {
        for (const edge of node.patterns) {
          const match = matchSegmentPattern(rawSegment, edge.literals);
          if (match) {
            const nextParams: ParamsDictionary = { ...params };

            for (let i = 0; i < edge.paramNames.length; i++) {
              nextParams[edge.paramNames[i]] = match[i];
            }
            visit(edge.node, index + 1, nextParams);
          }
        }
      }

      // 3. Param match (:name), never an empty segment (`/users//`)
      if (node.params && rawSegment !== '') {
        for (const [name, paramNode] of node.params) {
          visit(paramNode, index + 1, { ...params, [name]: rawSegment });
        }
      }

      // 4. Wildcard match (*name) — consumes one or more remaining segments
      if (node.wildcards) {
        const rest = segments.slice(index);

        for (const [name, wildcardNode] of node.wildcards) {
          visit(wildcardNode, segments.length, { ...params, [name]: rest });
        }
      }
    };

    visit(this.root, 0, {});

    if (matched.length > 1) {
      matched.sort((a, b) => a.layer.order - b.layer.order);
    }

    return matched;
  }

  handle(
    rawReq: IncomingMessage,
    rawRes: ServerResponse,
    app: Application,
    outerNext?: NextFunction,
  ): void {
    const req = enhanceRequest(rawReq, app, this.trustProxyFn);
    const res = enhanceResponse(rawRes);

    const pathname = extractPathname(req.url);
    req.path = pathname;
    const segments = splitPathname(pathname);
    const matched = this.match(segments);

    let index = 0;
    const reqWithBase = req as Request & { [ROUTE_BASE]?: string };
    const savedBaseUrl = req.baseUrl;
    const savedRouteBase = reqWithBase[ROUTE_BASE] ?? '';
    const savedUrl = req.url;
    const savedPath = req.path;
    const savedParams = req.params;

    const dispatch = (err?: unknown): void => {
      if (index >= matched.length) {
        req.baseUrl = savedBaseUrl;
        reqWithBase[ROUTE_BASE] = savedRouteBase;
        req.url = savedUrl;
        req.path = savedPath;
        req.params = savedParams;
        this.finish(req, res, err, outerNext);
        return;
      }

      const entry = matched[index++];
      const { layer } = entry;

      if (!layer.isMiddleware) {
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
      const prevRouteBase = reqWithBase[ROUTE_BASE] ?? '';
      const prevPath = req.path;
      const prevParams = req.params;

      const keys = Object.keys(entry.params);
      if (keys.length > 0) {
        try {
          req.params = decodeParams(prevParams, entry.params, keys);
        } catch (decodeErr) {
          if (err == null) {
            req.params = prevParams;
            dispatch(decodeErr);
            return;
          }
          // Preserve the original error; expose raw params instead.
          req.params = { ...prevParams, ...entry.params };
        }
      } else if (!layer.isMiddleware) {
        req.params = { ...prevParams };
      }

      if (layer.isMiddleware && entry.prefixSegmentCount > 0) {
        const { matchedPrefix, strippedUrl } = stripUrlPrefix(
          prevUrl,
          segments,
          entry.prefixSegmentCount,
          pathname,
        );
        req.baseUrl = `${prevBaseUrl}${matchedPrefix}`;
        reqWithBase[ROUTE_BASE] = `${prevRouteBase}${layer.mountPath!}`;
        req.url = strippedUrl;
        req.path = extractPathname(strippedUrl);
      }

      if (!layer.isMiddleware) {
        const fullPath = `${reqWithBase[ROUTE_BASE] ?? ''}${layer.routePath!}`;
        req.route = { path: layer.routePath!, fullPath };
        if (routeChannel.hasSubscribers && !parentStores.has(req)) {
          routeChannel.publish({
            method: req.method.toUpperCase(),
            route: fullPath,
            req,
          } satisfies RouteMatchEvent);
        }
      }

      invokeHandlers(layer.handlers, req, res, err, (nextErr?: unknown) => {
        req.url = prevUrl;
        req.baseUrl = prevBaseUrl;
        reqWithBase[ROUTE_BASE] = prevRouteBase;
        req.path = prevPath;
        req.params = prevParams;
        dispatch(nextErr);
      });
    };

    dispatch();
  }

  private finish(
    req: Request,
    res: Response,
    err: unknown,
    outerNext?: NextFunction,
  ) {
    if (outerNext) {
      outerNext(err);
      return;
    }

    if (res.headersSent || res.writableEnded) {
      if (err != null && !res.writableEnded) {
        /* v8 ignore next -- @preserve */
        (req.socket ?? res).destroy();
      }
      return;
    }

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
      /* v8 ignore next -- @preserve */
      const body = STATUS_CODES[status] ?? 'Internal Server Error';
      res.status(status);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Security-Policy', "default-src 'none'");
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Length', Buffer.byteLength(body));
      res.end(req.method === 'HEAD' ? undefined : body);
      return;
    }

    const body = `Cannot ${req.method} ${escapeHtml(req.originalUrl)}`;
    res.status(404);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Content-Security-Policy', "default-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', Buffer.byteLength(body));
    res.end(req.method === 'HEAD' ? undefined : body);
  }
}
