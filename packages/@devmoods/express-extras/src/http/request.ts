import { type IncomingMessage } from 'node:http';
import * as querystring from 'node:querystring';

import { resolveClientIp, resolveHost, resolveProtocol } from './trustProxy.js';
import {
  type Application,
  type ParsedQs,
  type Request,
  type TrustProxyFn,
} from './types.js';

const ENHANCED_REQUEST = Symbol('devmoods.enhancedRequest');

const MIME_ALIASES: Record<string, string> = {
  html: 'text/html',
  json: 'application/json',
  text: 'text/plain',
  txt: 'text/plain',
  xml: 'application/xml',
  js: 'application/javascript',
  css: 'text/css',
};

interface AcceptSpec {
  type: string;
  subtype: string;
  q: number;
  specificity: number;
  order: number;
}

// Browsers send the same list on many page loads. Bound both the number
// and the length of the headers we keep, since clients supply them.
const recentAcceptLists: { header: string; specs: AcceptSpec[] }[] = [];

function getAcceptSpecs(header: string): readonly AcceptSpec[] {
  if (header.length > 256 || !header.includes(',')) {
    return parseAcceptHeader(header);
  }

  for (const entry of recentAcceptLists) {
    if (entry.header === header) {
      return entry.specs;
    }
  }

  const specs = parseAcceptHeader(header);
  if (recentAcceptLists.length === 8) {
    recentAcceptLists.shift();
  }
  recentAcceptLists.push({ header, specs });
  return specs;
}

function parseAcceptHeader(header: string): AcceptSpec[] {
  const specs: AcceptSpec[] = [];
  const parts = header.split(',');

  for (let i = 0; i < parts.length; i++) {
    const raw = parts[i].trim();
    if (!raw) {
      continue;
    }

    const segments = raw.split(';');
    const mediaRange = segments[0].trim().toLowerCase();
    const slash = mediaRange.indexOf('/');
    if (slash <= 0 || slash === mediaRange.length - 1) {
      continue;
    }

    const type = mediaRange.slice(0, slash).trim();
    const subtype = mediaRange.slice(slash + 1).trim();

    let q = 1;
    let params = 0;

    for (let j = 1; j < segments.length; j++) {
      const param = segments[j].trim();
      if (!param) {
        continue;
      }
      const eq = param.indexOf('=');
      if (eq === -1) {
        continue;
      }
      const key = param.slice(0, eq).trim().toLowerCase();
      const val = param.slice(eq + 1).trim();
      if (key === 'q') {
        const parsed = Number(val);
        q = Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : 0;
        break;
      }
      params++;
    }

    const specificity =
      (type === '*' ? 0 : 4) + (subtype === '*' ? 0 : 2) + (params > 0 ? 1 : 0);

    specs.push({ type, subtype, q, specificity, order: i });
  }

  return specs;
}

function normalizeCandidate(candidate: string): [string, string] | null {
  const lower = candidate.trim().toLowerCase();
  const mime = MIME_ALIASES[lower] ?? lower;
  const slash = mime.indexOf('/');
  if (slash <= 0 || slash === mime.length - 1) {
    return null;
  }
  return [mime.slice(0, slash), mime.slice(slash + 1)];
}

export function negotiateAccept(
  acceptHeader: string | undefined,
  types: string | string[],
): string | false {
  const candidates = Array.isArray(types) ? types : [types];
  if (candidates.length === 0) {
    return false;
  }

  if (!acceptHeader || !acceptHeader.trim()) {
    return candidates[0];
  }

  const specs = getAcceptSpecs(acceptHeader);
  if (specs.length === 0) {
    return false;
  }

  let bestCandidate: string | false = false;
  let bestQ = 0;
  let bestSpecificity = -1;
  let bestOrder = Infinity;

  for (const candidate of candidates) {
    const normalized = normalizeCandidate(candidate);
    if (!normalized) {
      continue;
    }
    const [candType, candSubtype] = normalized;

    let matchedSpec: AcceptSpec | undefined;

    for (const spec of specs) {
      const typeMatches = spec.type === '*' || spec.type === candType;
      const subtypeMatches =
        spec.subtype === '*' || spec.subtype === candSubtype;
      if (!typeMatches || !subtypeMatches) {
        continue;
      }
      if (
        !matchedSpec ||
        spec.specificity > matchedSpec.specificity ||
        (spec.specificity === matchedSpec.specificity && spec.q > matchedSpec.q)
      ) {
        matchedSpec = spec;
      }
    }

    if (matchedSpec && matchedSpec.q > 0) {
      const isBetter =
        matchedSpec.q > bestQ ||
        (matchedSpec.q === bestQ &&
          (matchedSpec.specificity > bestSpecificity ||
            (matchedSpec.specificity === bestSpecificity &&
              matchedSpec.order < bestOrder)));
      if (isBetter) {
        bestQ = matchedSpec.q;
        bestSpecificity = matchedSpec.specificity;
        bestOrder = matchedSpec.order;
        bestCandidate = candidate;
      }
    }
  }

  return bestCandidate;
}

export function extractPathname(url: string): string {
  const qIndex = url.indexOf('?');
  const pathname = qIndex === -1 ? url : url.slice(0, qIndex);
  /* v8 ignore next -- @preserve */
  return pathname || '/';
}

export function parseQueryString(url: string): ParsedQs {
  const qIndex = url.indexOf('?');
  if (qIndex === -1 || qIndex === url.length - 1) {
    return Object.create(null) as ParsedQs;
  }
  return querystring.parse(url.slice(qIndex + 1));
}

export function enhanceRequest(
  rawReq: IncomingMessage,
  app: Application,
  trustProxy: TrustProxyFn,
): Request {
  const req = rawReq as Request & { [ENHANCED_REQUEST]?: boolean };
  if (req[ENHANCED_REQUEST]) {
    return req;
  }
  req[ENHANCED_REQUEST] = true;

  /* v8 ignore next -- @preserve */
  const url = rawReq.url || '/';
  req.url = url;
  req.originalUrl = url;
  req.baseUrl = '';
  req.path = extractPathname(url);
  req.params = {};
  req.query = parseQueryString(url);
  req.app = app;

  req.get = function get(name: string): string | undefined {
    const lower = name.toLowerCase();
    const value =
      lower === 'referer' || lower === 'referrer'
        ? (this.headers.referrer ?? this.headers.referer)
        : this.headers[lower];
    return Array.isArray(value) ? value.join(', ') : value;
  };

  req.accepts = function accepts(types: string | string[]): string | false {
    return negotiateAccept(this.get('accept'), types);
  };

  Object.defineProperties(req, proxyProperties(trustProxy));
  return req;
}

// Share the getters for a compiled trust policy. Each read still uses the
// headers and socket of the request it was called on.
const propertiesByTrust = new WeakMap<TrustProxyFn, PropertyDescriptorMap>();

function proxyProperties(trustProxy: TrustProxyFn): PropertyDescriptorMap {
  const cached = propertiesByTrust.get(trustProxy);
  if (cached) {
    return cached;
  }

  const properties = {
    ip: {
      configurable: true,
      enumerable: true,
      get(this: Request) {
        return resolveClientIp(this, trustProxy);
      },
    },
    protocol: {
      configurable: true,
      enumerable: true,
      get(this: Request) {
        return resolveProtocol(this, trustProxy);
      },
    },
    secure: {
      configurable: true,
      enumerable: true,
      get(this: Request) {
        return this.protocol === 'https';
      },
    },
    host: {
      configurable: true,
      enumerable: true,
      get(this: Request) {
        return resolveHost(this, trustProxy);
      },
    },
  };
  propertiesByTrust.set(trustProxy, properties);
  return properties;
}
