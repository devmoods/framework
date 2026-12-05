import { type RequestListener, type Server } from 'node:http';

import { createAdaptorServer, getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';

import { before, errorHandler, notFound } from './middleware.js';
import { compileTrust, setTrust } from './request.js';
import { getRoutes, toResponse } from './router.js';

import {
  createLifecycle,
  DEFAULT_TRUST_PROXY,
  type ExpressServerOptions,
} from '../listen.js';
import { routeDefinitionsKey } from '../router.js';

export type ServerOptions = ExpressServerOptions;

/** A Hono app with a server, resources, health checks and shutdown. */
export class ImpressApp extends Hono {
  /** The Node server. It listens after `start()`. */
  readonly server: Server;
  /** Calls the app like the server does, for `createTestClient()`. */
  readonly listener: RequestListener;
  /** Start the resources, then listen on `PORT`. */
  readonly start: () => Promise<void>;
  /** Stop listening, after the requests are done. */
  readonly stop: () => Promise<boolean>;
  /** Shut down like on SIGTERM. It exits the process. */
  readonly terminate: () => Promise<void>;
  readonly #lifecycle: ReturnType<typeof createLifecycle>;

  constructor(options: ServerOptions = {}) {
    super();
    const trust = compileTrust(options.trustProxy ?? DEFAULT_TRUST_PROXY);
    this.use(async (c, next) => {
      setTrust(c, trust);
      await next();
    });

    // `overrideGlobalObjects: false`, or the global Request and Response are
    // replaced for the whole process.
    this.listener = getRequestListener(this.fetch, {
      overrideGlobalObjects: false,
    });
    this.server = createAdaptorServer({
      fetch: this.fetch,
      overrideGlobalObjects: false,
    }) as Server;
    this.#lifecycle = createLifecycle(this.server, options);
    this.start = this.#lifecycle.start;
    this.stop = this.#lifecycle.stop;
    this.terminate = this.#lifecycle.terminate;

    // Problem JSON, as on Express. Apps can set their own.
    this.onError(errorHandler());
    this.notFound(notFound());

    this.get('/health/:type?', before(), async (c) => {
      const type = c.req.param('type') || c.req.query('type') || 'ready';
      return toResponse(c, await this.#lifecycle.health(type), undefined);
    });
  }

  /** The port it listens on, after `start()`. */
  get port() {
    return this.#lifecycle.port;
  }

  [routeDefinitionsKey]() {
    return getRoutes(this);
  }
}

/**
 * A Hono app with what `impress()` on Express gives: a server that shuts
 * down gracefully, resources, `/health`, and `trust proxy`.
 */
export function impress(options: ServerOptions = {}) {
  return new ImpressApp(options);
}
