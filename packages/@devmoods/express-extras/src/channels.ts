import { createHash } from 'node:crypto';

import { config } from '@devmoods/config';
import { standardValidate, ValidationError } from '@devmoods/fetch';
import {
  escapePostgresIdentifier,
  mapPostgresError,
  type Postgres,
  PostgresError,
} from '@devmoods/postgres';
import { type StandardSchemaV1 } from '@standard-schema/spec';
import { type Request } from 'express';

import { requestContext } from './context.js';
import { getLogger } from './logger.js';
import { type RedisClient } from './redis.js';
import { type ExtractParams, type TypedRequestHandler } from './router.js';
import { writeChunk, type ClientState } from './streams.js';

const logger = getLogger();

const defaultGetIdFromMessage: EventStreamSseOptions<StandardSchemaV1>['getIdFromMessage'] =
  (message: unknown) => {
    /* v8 ignore next -- @preserve */
    if (typeof message === 'object' && message !== null && 'id' in message) {
      return `${message.id}`;
    }
    return undefined;
  };

export interface EventStreamSseOptions<Schema extends StandardSchemaV1> {
  channels: (req: Request) => string[] | Promise<string[]>;
  getIdFromMessage?: (
    message: StandardSchemaV1.InferOutput<Schema>,
  ) => string | undefined;
}

export interface EventStreamSubscriber {
  /** Subscribe to logical channel names; any transport-specific prefixes belong to the backend. */
  subscribe: (
    channels: string[],
    listener: (message: string) => void,
  ) => Promise<void>;
  close: () => void;
}

export interface EventStreamSubscriberOptions {
  /** Called when the backend loses the subscription. The subscriber is closed by then. */
  onError?: (error: Error) => void;
}

export interface EventStreamBackend {
  /** Publish to a logical channel, returning a subscriber count when the backend provides one. */
  publish: (channel: string, message: string) => Promise<number | void>;
  createSubscriber: (
    options?: EventStreamSubscriberOptions,
  ) => Promise<EventStreamSubscriber>;
  /**
   * Closes all subscribers, which get `onError`, and the connection they
   * share. New subscribers are rejected after this. Publishing still works.
   */
  close?: () => Promise<void>;
}

const backendClosedError = () => new Error('Event stream backend is closed');

/** In-process Pub/Sub. Share an instance to share channels; messages are not retained. */
export class MemoryEventStreamBackend implements EventStreamBackend {
  private subscribers = new Set<Map<string, Set<(message: string) => void>>>();
  private closers = new Set<() => void>();
  private closed = false;

  async publish(channel: string, message: string): Promise<number> {
    const deliveries = [...this.subscribers].map((subscriptions) => [
      ...(subscriptions.get(channel) ?? []),
    ]);
    let count = 0;
    for (const listeners of deliveries) {
      if (listeners.length > 0) {
        count++;
        for (const listener of listeners) {
          listener(message);
        }
      }
    }
    return count;
  }

  async createSubscriber({
    onError,
  }: EventStreamSubscriberOptions = {}): Promise<EventStreamSubscriber> {
    if (this.closed) {
      throw backendClosedError();
    }
    const subscriptions = new Map<string, Set<(message: string) => void>>();
    let closed = false;
    const close = () => {
      closed = true;
      this.closers.delete(closeWithError);
      this.subscribers.delete(subscriptions);
      subscriptions.clear();
    };
    const closeWithError = () => {
      close();
      onError?.(backendClosedError());
    };
    this.closers.add(closeWithError);
    return {
      subscribe: async (channels, listener) => {
        if (closed) {
          throw new Error('Subscriber is closed');
        }
        for (const channel of channels) {
          let listeners = subscriptions.get(channel);
          if (!listeners) {
            listeners = new Set();
            subscriptions.set(channel, listeners);
          }
          listeners.add(listener);
        }
        this.subscribers.add(subscriptions);
      },
      close,
    };
  }

  async close() {
    this.closed = true;
    for (const close of [...this.closers]) {
      close();
    }
  }
}

type Listener = (message: string) => void;

interface SharedSubscriber {
  subscriptions: Map<string, Set<Listener>>;
  closed: boolean;
  /** Why the session closed this subscriber, if it did. */
  error?: Error;
  onError?: (error: Error) => void;
}

const subscriberClosedError = () => new Error('Subscriber is closed');

/** One Redis connection in subscriber mode, shared by all open subscribers of a backend. */
class RedisSubscribeSession {
  readonly ready: Promise<void>;
  private connection: RedisClient;
  private subscribers = new Set<SharedSubscriber>();
  /** Wire channel → subscribers listening to it. */
  private channels = new Map<string, Set<SharedSubscriber>>();
  /** Wire channel → its SUBSCRIBE, so subscribers can share it. */
  private subscribes = new Map<string, Promise<unknown>>();
  private closed = false;
  private error?: Error;
  private onClose: () => void;

  constructor(redis: RedisClient, onClose: () => void) {
    this.onClose = onClose;
    this.connection = redis.duplicate();
    // Stays attached after close, so a late error is never unhandled.
    this.connection.on('error', this.onError);
    this.ready = this.connection.connect().then(
      () => undefined,
      (error: Error) => {
        this.close(error);
        throw this.error;
      },
    );
  }

  private onMessage = (message: string, channel: string) => {
    for (const subscriber of [...(this.channels.get(channel) ?? [])]) {
      for (const listener of [...subscriber.subscriptions.get(channel)!]) {
        listener(message);
      }
    }
  };

  /**
   * Redis would reconnect and subscribe again by itself, but messages sent in
   * between are lost. Close everything instead, so streams end and clients
   * reconnect and catch up, like with Postgres.
   */
  private onError = (error: Error) => {
    if (this.closed) {
      return;
    }
    logger.error(error);
    this.close(error);
  };

  addSubscriber(onError?: (error: Error) => void): EventStreamSubscriber {
    const subscriber: SharedSubscriber = {
      subscriptions: new Map(),
      closed: false,
      onError,
    };
    this.subscribers.add(subscriber);
    return {
      subscribe: (channels, listener) =>
        this.subscribe(subscriber, channels, listener),
      close: () => this.removeSubscriber(subscriber),
    };
  }

  private async subscribe(
    subscriber: SharedSubscriber,
    channels: string[],
    listener: Listener,
  ) {
    if (subscriber.closed) {
      throw subscriber.error ?? subscriberClosedError();
    }
    const pending: Promise<unknown>[] = [];
    for (const channel of new Set(channels)) {
      let listeners = subscriber.subscriptions.get(channel);
      if (!listeners) {
        listeners = new Set();
        subscriber.subscriptions.set(channel, listeners);
      }
      listeners.add(listener);
      let channelSubscribers = this.channels.get(channel);
      if (!channelSubscribers) {
        channelSubscribers = new Set();
        this.channels.set(channel, channelSubscribers);
      }
      channelSubscribers.add(subscriber);

      let subscribe = this.subscribes.get(channel);
      if (!subscribe) {
        subscribe = this.connection.subscribe(channel, this.onMessage);
        this.subscribes.set(channel, subscribe);
      }
      pending.push(subscribe);
    }
    try {
      await Promise.all(pending);
    } catch (error) {
      if (!subscriber.closed) {
        this.removeSubscriber(subscriber);
        throw error;
      }
    }
    if (subscriber.closed) {
      throw subscriber.error ?? subscriberClosedError();
    }
  }

  private removeSubscriber(subscriber: SharedSubscriber, error?: Error) {
    if (subscriber.closed) {
      return;
    }
    subscriber.closed = true;
    this.subscribers.delete(subscriber);
    for (const channel of subscriber.subscriptions.keys()) {
      const channelSubscribers = this.channels.get(channel)!;
      channelSubscribers.delete(subscriber);
      if (channelSubscribers.size === 0) {
        this.channels.delete(channel);
        // A failed SUBSCRIBE removes all its waiters, so the next one retries.
        this.subscribes.delete(channel);
        // The last subscriber closes the connection, so skip UNSUBSCRIBE then.
        if (!this.closed && this.subscribers.size > 0) {
          this.connection
            .unsubscribe(channel, this.onMessage)
            .catch((unsubscribeError: Error) => {
              logger.error(unsubscribeError);
            });
        }
      }
    }
    subscriber.subscriptions.clear();
    if (error) {
      subscriber.error = error;
      subscriber.onError?.(error);
    }
    if (this.subscribers.size === 0) {
      this.close();
    }
  }

  close(error?: Error) {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.error = error;
    this.onClose();
    for (const subscriber of [...this.subscribers]) {
      this.removeSubscriber(subscriber, error);
    }
    if (error) {
      // Stop reconnecting; the next subscriber opens a new connection.
      try {
        this.connection.destroy();
      } catch {
        // Already closed.
      }
    } else {
      void Promise.resolve(this.connection.close()).catch((closeError) => {
        logger.error(closeError);
      });
    }
  }
}

/**
 * Redis Pub/Sub. All subscribers share one connection, open while any of them
 * is open. If that connection fails, every subscriber is closed and told
 * through `onError`; the next subscriber opens a new one.
 */
export class RedisEventStreamBackend implements EventStreamBackend {
  redis: RedisClient;
  private keyPrefix: string;
  private session?: RedisSubscribeSession;
  private closed = false;

  constructor(redis: RedisClient) {
    this.redis = redis;
    this.keyPrefix = `${config.REDIS_KEY_PREFIX}events:`;
  }

  /** Returns how many connections got the message: one per open backend. */
  publish(channel: string, message: string) {
    return this.redis.publish(`${this.keyPrefix}${channel}`, message);
  }

  async createSubscriber({
    onError,
  }: EventStreamSubscriberOptions = {}): Promise<EventStreamSubscriber> {
    if (this.closed) {
      throw backendClosedError();
    }
    this.session ??= new RedisSubscribeSession(this.redis, () => {
      this.session = undefined;
    });
    const session = this.session;
    const { subscribe, close } = session.addSubscriber(onError);
    await session.ready;
    return {
      subscribe: (channels, listener) =>
        subscribe(
          channels.map((channel) => `${this.keyPrefix}${channel}`),
          listener,
        ),
      close,
    };
  }

  /** Destroys the shared connection, so it never waits for Redis. */
  async close() {
    this.closed = true;
    this.session?.close(backendClosedError());
  }
}

export interface PostgresEventStreamBackendOptions {
  /** Isolate streams sharing a database. Defaults to "events". */
  namespace?: string;
  /**
   * Where to connect to listen. Defaults to the connection string of
   * `postgres`. Set it when queries go through PgBouncer in transaction mode,
   * which can not keep `LISTEN`, to connect straight to the database.
   */
  listenConnectionString?: string;
}

interface ListenClient {
  query: (text: string) => Promise<unknown>;
  end: () => Promise<void>;
  on: (event: string, listener: (...args: any[]) => void) => unknown;
  off: (event: string, listener: (...args: any[]) => void) => unknown;
}

/** A server error (SQLSTATE) leaves the session usable; anything else, like a timeout, does not. */
const isServerError = (error: unknown) =>
  mapPostgresError(error) instanceof PostgresError;

/** One LISTEN connection shared by all open subscribers of a backend. */
class PostgresListenSession {
  readonly ready: Promise<void>;
  private client?: ListenClient;
  private subscribers = new Set<SharedSubscriber>();
  /** Wire channel → subscribers listening to it. */
  private channels = new Map<string, Set<SharedSubscriber>>();
  /** Wire channel → its LISTEN query, so subscribers can share it. */
  private listens = new Map<string, Promise<unknown>>();
  private closed = false;
  /** Why the session closed. */
  private closeError = subscriberClosedError();
  private onClose: () => void;

  constructor(connect: () => Promise<ListenClient>, onClose: () => void) {
    this.onClose = onClose;
    this.ready = connect().then(
      (client) => {
        // Closed while it connected, for example by `backend.close()`.
        if (this.closed) {
          client.end().catch(() => {});
          throw this.closeError;
        }
        this.client = client;
        client.on('notification', this.onNotification);
        client.on('error', this.onError);
        client.on('end', this.onEnd);
      },
      (error) => {
        this.close();
        throw error;
      },
    );
  }

  private onNotification = (notification: {
    channel: string;
    payload?: string;
  }) => {
    for (const subscriber of [
      ...(this.channels.get(notification.channel) ?? []),
    ]) {
      for (const listener of [
        ...subscriber.subscriptions.get(notification.channel)!,
      ]) {
        listener(notification.payload ?? '');
      }
    }
  };

  private onError = (error: Error) => {
    logger.error(error);
    this.close(error);
  };

  private onEnd = () => {
    this.close(new Error('Postgres connection ended'));
  };

  addSubscriber(onError?: (error: Error) => void): EventStreamSubscriber {
    const subscriber: SharedSubscriber = {
      subscriptions: new Map(),
      closed: false,
      onError,
    };
    this.subscribers.add(subscriber);
    return {
      subscribe: (channels, listener) =>
        this.subscribe(subscriber, channels, listener),
      close: () => this.removeSubscriber(subscriber),
    };
  }

  private async subscribe(
    subscriber: SharedSubscriber,
    channels: string[],
    listener: Listener,
  ) {
    if (subscriber.closed) {
      throw subscriberClosedError();
    }
    try {
      for (const channel of new Set(channels)) {
        let listeners = subscriber.subscriptions.get(channel);
        if (!listeners) {
          listeners = new Set();
          subscriber.subscriptions.set(channel, listeners);
        }
        listeners.add(listener);
        let channelSubscribers = this.channels.get(channel);
        if (!channelSubscribers) {
          channelSubscribers = new Set();
          this.channels.set(channel, channelSubscribers);
        }
        channelSubscribers.add(subscriber);

        let listen = this.listens.get(channel);
        if (!listen) {
          listen = this.query(`LISTEN ${escapePostgresIdentifier(channel)}`);
          this.listens.set(channel, listen);
        }
        await listen;
        if (subscriber.closed) {
          throw subscriberClosedError();
        }
      }
    } catch (error) {
      const closed = subscriber.closed;
      this.removeSubscriber(subscriber);
      throw closed ? (subscriber.error ?? subscriberClosedError()) : error;
    }
  }

  /** After a client-side failure the LISTEN state is unknown, so drop the session. */
  private async query(text: string) {
    try {
      return await this.client!.query(text);
    } catch (error) {
      if (!this.closed && !isServerError(error)) {
        logger.error(error as Error);
        this.close(error as Error);
      }
      throw error;
    }
  }

  private removeSubscriber(subscriber: SharedSubscriber, error?: Error) {
    if (subscriber.closed) {
      return;
    }
    subscriber.closed = true;
    this.subscribers.delete(subscriber);
    for (const channel of subscriber.subscriptions.keys()) {
      const channelSubscribers = this.channels.get(channel)!;
      channelSubscribers.delete(subscriber);
      if (channelSubscribers.size === 0) {
        this.channels.delete(channel);
        // A failed LISTEN removes all its waiters, so the next one retries.
        this.listens.delete(channel);
        // The last subscriber destroys the connection, so skip UNLISTEN then.
        if (!this.closed && this.subscribers.size > 0) {
          this.query(`UNLISTEN ${escapePostgresIdentifier(channel)}`).catch(
            (unlistenError: Error) => {
              if (isServerError(unlistenError)) {
                logger.error(unlistenError);
              }
            },
          );
        }
      }
    }
    subscriber.subscriptions.clear();
    if (error) {
      subscriber.error = error;
      subscriber.onError?.(error);
    }
    if (this.subscribers.size === 0) {
      this.close();
    }
  }

  close(error?: Error) {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (error) {
      this.closeError = error;
    }
    this.onClose();
    for (const subscriber of [...this.subscribers]) {
      this.removeSubscriber(subscriber, error);
    }
    if (this.client) {
      this.client.off('notification', this.onNotification);
      this.client.off('error', this.onError);
      this.client.off('end', this.onEnd);
      // `connectClient()` keeps a listener for errors that come after this.
      this.client.end().catch(() => {});
    }
  }
}

/** The `LISTEN` channel for a logical channel, within PostgreSQL's 63-byte identifier limit. */
export function postgresChannelName(namespace: string, channel: string) {
  const hash = createHash('sha256')
    .update(JSON.stringify([namespace, channel]))
    .digest('base64url');
  return `events_${hash}`;
}

/**
 * LISTEN/NOTIFY Pub/Sub. All subscribers share one connection of their own,
 * outside the pool, open while any of them is open. If that connection fails,
 * every subscriber is closed and told through `onError`; the next subscriber
 * opens a new one.
 */
export class PostgresEventStreamBackend implements EventStreamBackend {
  private postgres: Postgres;
  private namespace: string;
  private listenConnectionString?: string;
  private session?: PostgresListenSession;
  private closed = false;

  constructor(
    postgres: Postgres,
    {
      namespace = 'events',
      listenConnectionString,
    }: PostgresEventStreamBackendOptions = {},
  ) {
    this.postgres = postgres;
    this.namespace = namespace;
    this.listenConnectionString = listenConnectionString;
  }

  private channelName(channel: string): string {
    return postgresChannelName(this.namespace, channel);
  }

  async publish(channel: string, message: string): Promise<void> {
    if (Buffer.byteLength(message, 'utf8') >= 8000) {
      throw new RangeError(
        'Postgres event messages must be smaller than 8000 bytes',
      );
    }
    // Use the wrapper so notifications participate in the current transaction.
    await this.postgres.query('SELECT pg_notify($1, $2)', [
      this.channelName(channel),
      message,
    ]);
  }

  async createSubscriber({
    onError,
  }: EventStreamSubscriberOptions = {}): Promise<EventStreamSubscriber> {
    if (this.closed) {
      throw backendClosedError();
    }
    // LISTEN needs its own session, independent of request transactions, and
    // outside the pool, so it never holds a connection that queries need.
    this.session ??= new PostgresListenSession(
      () =>
        this.postgres.connectClient({
          connectionString: this.listenConnectionString,
        }) as Promise<unknown> as Promise<ListenClient>,
      () => {
        this.session = undefined;
      },
    );
    const session = this.session;
    const subscriber = session.addSubscriber(onError);
    await session.ready;
    const { subscribe, close } = subscriber;
    return {
      subscribe: (channels, listener) =>
        subscribe(
          channels.map((channel) => this.channelName(channel)),
          listener,
        ),
      close,
    };
  }

  async close() {
    this.closed = true;
    this.session?.close(backendClosedError());
  }
}

/** A message after parse and validate, or undefined if it was dropped. */
type Decoded = { value: unknown; data: string } | undefined;

export interface EventStreamOptions<Schema extends StandardSchemaV1> {
  schema: Schema;
  heartbeatInterval?: number;
}

export function createEventStream<
  Channels extends string,
  Schema extends StandardSchemaV1,
>(backend: EventStreamBackend, options: EventStreamOptions<Schema>) {
  const subscribers = new Set<() => void>();

  const decodeMessage = async (message: string): Promise<Decoded> => {
    let parsedMessage: unknown;
    try {
      parsedMessage = JSON.parse(message);
    } catch (error: any) {
      logger.error(error);
      return undefined;
    }
    try {
      const value = await standardValidate(options.schema, parsedMessage);
      return { value, data: JSON.stringify(value) };
    } catch (error: any) {
      if (error instanceof ValidationError) {
        logger.warn('event stream dropped invalid message', {
          issues: error.issues,
        });
      } else {
        logger.error(error);
      }
      return undefined;
    }
  };

  // A backend gives a message to all its listeners in one go, so the streams
  // share one parse, validate and stringify per message. Equal payloads in the
  // same tick also share one result.
  let batch: Map<string, Promise<Decoded>> | undefined;
  const decode = (message: string) => {
    if (!batch) {
      batch = new Map();
      queueMicrotask(() => {
        batch = undefined;
      });
    }
    let decoded = batch.get(message);
    if (!decoded) {
      decoded = decodeMessage(message);
      batch.set(message, decoded);
    }
    return decoded;
  };

  const sse = <const Path extends string>({
    channels,
    getIdFromMessage = defaultGetIdFromMessage,
  }: EventStreamSseOptions<Schema>): TypedRequestHandler<
    ExtractParams<Path>,
    any,
    any,
    any
  > => {
    return async (req, res, next) => {
      let subscriber: EventStreamSubscriber | undefined;
      let subscriberClosed = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let closed = false;

      const state: ClientState = {
        draining: false,
        queue: [],
        maxQueue: 1000,
      };

      const store = requestContext.getStore();
      const { socket } = req;
      let headersWritten = false;
      let resolveReady!: () => void;
      const readyPromise = new Promise<void>((resolve) => {
        resolveReady = resolve;
      });
      const withStore = (fn: () => void) =>
        store ? requestContext.run(store, fn) : fn();

      const closeSubscriber = () => {
        if (!subscriber || subscriberClosed) {
          return;
        }
        subscriberClosed = true;
        subscriber.close();
      };

      const close = () => {
        if (closed) {
          closeSubscriber();
          return;
        }
        closed = true;
        resolveReady();
        withStore(() => {
          logger.info('event stream close');
          if (heartbeat) {
            clearInterval(heartbeat);
          }
          closeSubscriber();
        });
      };

      const gracefulClose = () => {
        /* v8 ignore next -- @preserve */
        if (closed) {
          return;
        }

        /* v8 ignore next -- @preserve */
        if (!res.writableEnded) {
          writeChunk(res, 'event: close\ndata: shutdown\n\n', state);
          res.end();
        }

        close();
      };

      const cleanup = () => {
        res.off('close', cleanup);
        res.off('finish', cleanup);
        req.off('aborted', cleanup);
        socket?.off('error', cleanup);
        subscribers.delete(gracefulClose);
        close();
      };

      const isDisconnected = () =>
        closed || req.readableAborted || res.destroyed || res.writableEnded;

      subscribers.add(gracefulClose);
      res.on('close', cleanup);
      res.on('finish', cleanup);
      req.on('aborted', cleanup);
      socket?.on('error', cleanup);

      // The client may have left before this handler ran, so 'close' is gone.
      if (isDisconnected()) {
        cleanup();
        return;
      }

      try {
        subscriber = await backend.createSubscriber({
          onError: () => {
            // End the stream so the client reconnects and catches up. Before
            // the headers are written, subscribe() rejects instead.
            if (headersWritten && !isDisconnected()) {
              res.end();
            }
          },
        });
        if (isDisconnected()) {
          cleanup();
          return;
        }

        const listener = ({ value, data }: NonNullable<Decoded>) => {
          try {
            withStore(() => {
              /* v8 ignore next -- @preserve */
              if (!res.writableEnded && !res.destroyed) {
                const rawId = getIdFromMessage?.(value);
                const id = rawId?.replace(/[\r\n]+/g, '');
                const event = `${id ? `id: ${id}\n` : ''}event: data\ndata: ${data}\n\n`;
                writeChunk(res, event, state);
              }
            });
          } catch (error: any) {
            /* v8 ignore next -- @preserve */
            logger.error(error);
          }
        };

        const _channels = await channels(req as any);
        if (isDisconnected()) {
          cleanup();
          return;
        }
        // Validate in arrival order and wait until headers are written, so
        // messages arriving during subscribe are never missed or written early.
        let pending = readyPromise;
        await subscriber.subscribe(_channels, (message) => {
          const decoded = decode(message);
          pending = pending.then(async () => {
            const result = await decoded;
            if (headersWritten && result) {
              listener(result);
            }
          });
        });
        if (isDisconnected()) {
          cleanup();
          return;
        }

        logger.info('event stream subscribe', { channels: _channels });

        const headers = {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'x-accel-buffering': 'no',
        };

        res.writeHead(200, headers);
        headersWritten = true;
        writeChunk(res, 'retry: 10000\n', state);
        resolveReady();

        heartbeat = setInterval(() => {
          try {
            /* v8 ignore next -- @preserve */
            if (!isDisconnected()) {
              writeChunk(res, 'event: heartbeat\ndata: ping\n\n', state);
            }
          } catch (error: any) {
            /* v8 ignore next -- @preserve */
            logger.error(error);
          }
        }, options.heartbeatInterval ?? 15000);
      } catch (error) {
        const disconnected = isDisconnected();
        cleanup();
        /* v8 ignore next -- @preserve */
        if (!disconnected) {
          next(error);
        }
      }
    };
  };

  /**
   * An event stream as a Web `Response`, for frameworks whose handlers return
   * one, like Hono. Check access before: `channels` are subscribed as they
   * are. The stream ends when `signal` aborts, the reader cancels, the
   * backend loses the subscription, or `close()` is called.
   */
  const sseResponse = async ({
    channels,
    getIdFromMessage = defaultGetIdFromMessage,
    signal,
  }: {
    channels: string[];
    getIdFromMessage?: EventStreamSseOptions<Schema>['getIdFromMessage'];
    signal?: AbortSignal;
  }): Promise<Response> => {
    const store = requestContext.getStore();
    const withStore = (fn: () => void) =>
      store ? requestContext.run(store, fn) : fn();
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let subscriber: EventStreamSubscriber | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let closed = false;

    const write = (chunk: string) => {
      if (!closed) {
        controller.enqueue(encoder.encode(chunk));
      }
    };

    const close = () => {
      if (closed) {
        return;
      }
      closed = true;
      clearInterval(heartbeat);
      subscribers.delete(gracefulClose);
      signal?.removeEventListener('abort', close);
      subscriber?.close();
      // A reader that cancelled has closed it already.
      try {
        controller.close();
      } catch {}
      withStore(() => logger.info('event stream close'));
    };

    const gracefulClose = () => {
      write('event: close\ndata: shutdown\n\n');
      close();
    };

    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController;
      },
      cancel: close,
    });

    subscribers.add(gracefulClose);
    signal?.addEventListener('abort', close, { once: true });
    try {
      subscriber = await backend.createSubscriber({ onError: close });
      // Messages are written in arrival order, after their validation.
      let pending = Promise.resolve();
      await subscriber.subscribe(channels, (message) => {
        const decoded = decode(message);
        pending = pending.then(async () => {
          const result = await decoded;
          if (result) {
            withStore(() => {
              const id = getIdFromMessage?.(result.value)?.replace(
                /[\r\n]+/g,
                '',
              );
              write(
                `${id ? `id: ${id}\n` : ''}event: data\ndata: ${result.data}\n\n`,
              );
            });
          }
        });
      });
    } catch (error) {
      close();
      throw error;
    }
    if (signal?.aborted) {
      close();
    }

    logger.info('event stream subscribe', { channels });
    write('retry: 10000\n');
    if (!closed) {
      heartbeat = setInterval(
        () => write('event: heartbeat\ndata: ping\n\n'),
        options.heartbeatInterval ?? 15000,
      );
    }

    return new Response(body, {
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'x-accel-buffering': 'no',
      },
    });
  };

  /** Rejects with a ValidationError when the message does not match the schema. */
  const publish = async (
    channel: Channels,
    message: StandardSchemaV1.InferInput<Schema>,
  ) => {
    await standardValidate(options.schema, message);
    return backend.publish(channel, JSON.stringify(message));
  };

  const close = async () => {
    for (const closeSubscriber of subscribers) {
      closeSubscriber();
    }
    subscribers.clear();
  };

  return { sse, sseResponse, publish, close };
}
