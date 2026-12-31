import { createHash } from 'node:crypto';
import * as diagnosticsChannel from 'node:diagnostics_channel';

import { config } from '@devmoods/config';
import { standardValidate, ValidationError } from '@devmoods/fetch';
import {
  escapePostgresIdentifier,
  mapPostgresError,
  type Postgres,
  PostgresError,
} from '@devmoods/postgres';
import { type StandardSchemaV1 } from '@standard-schema/spec';

import { requestContext } from './context.js';
import { type Request } from './http/types.js';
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

type Listener = (message: string) => void;

interface MemorySubscription {
  order: number;
  listeners: Set<Listener>;
}

interface MemoryChannel {
  subscribers: Map<number, MemorySubscription>;
  needsSort: boolean;
}

function notifyListeners(listeners: Set<Listener>, message: string) {
  // Closing clears the set. Additions wait for the next message.
  let remaining = listeners.size;

  for (const listener of listeners) {
    listener(message);
    if (--remaining === 0) {
      break;
    }
  }
}

/** In-process Pub/Sub. Share an instance to share channels; messages are not retained. */
export class MemoryEventStreamBackend implements EventStreamBackend {
  private channels = new Map<string, MemoryChannel>();
  private subscribers = new Set<number>();
  private nextOrder = 0;
  // Counts channels added after a subscriber's first subscribe() call.
  private lateJoins = 0;
  private closers = new Set<() => void>();
  private closed = false;

  async publish(channel: string, message: string): Promise<number> {
    const group = this.channels.get(channel);
    if (!group) {
      return 0;
    }

    // Delivery follows the first subscribe() on any channel. Only a
    // subscriber joining another channel later can be out of order.
    if (group.needsSort) {
      group.subscribers = new Map(
        [...group.subscribers].sort(([a], [b]) => a - b),
      );
      group.needsSort = false;
    }

    // A new subscriber waits for the next message.
    const end = this.nextOrder;
    const lateJoins = this.lateJoins;
    let count = 0;

    for (const { order, listeners } of group.subscribers.values()) {
      if (order >= end) {
        break;
      }
      notifyListeners(listeners, message);
      count++;

      if (lateJoins !== this.lateJoins) {
        return count + this.publishRemaining(channel, message, order, end);
      }
    }
    return count;
  }

  // A listener may have added this channel to a subscriber whose turn
  // hasn't come yet. Check the remaining subscribers once in order, even
  // if more join during delivery.
  private publishRemaining(
    channel: string,
    message: string,
    after: number,
    end: number,
  ) {
    let count = 0;

    for (const order of this.subscribers) {
      if (order <= after || order >= end) {
        continue;
      }
      const subscription = this.channels.get(channel)?.subscribers.get(order);
      if (subscription) {
        notifyListeners(subscription.listeners, message);
        count++;
      }
    }
    return count;
  }

  private join(
    channel: string,
    subscription: MemorySubscription,
    late: boolean,
  ) {
    let group = this.channels.get(channel);
    if (!group) {
      group = { subscribers: new Map(), needsSort: false };
      this.channels.set(channel, group);
    }
    group.subscribers.set(subscription.order, subscription);
    if (late) {
      group.needsSort = true;
      this.lateJoins++;
    }
  }

  async createSubscriber({
    onError,
  }: EventStreamSubscriberOptions = {}): Promise<EventStreamSubscriber> {
    if (this.closed) {
      throw backendClosedError();
    }
    const subscriptions = new Map<string, Set<Listener>>();
    let order: number | undefined;
    let closed = false;
    const close = () => {
      closed = true;
      this.closers.delete(closeWithError);
      if (order !== undefined) {
        this.subscribers.delete(order);

        for (const [channel, listeners] of subscriptions) {
          listeners.clear();
          const { subscribers } = this.channels.get(channel)!;
          subscribers.delete(order);
          if (subscribers.size === 0) {
            this.channels.delete(channel);
          }
        }
        order = undefined;
      }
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
            if (order !== undefined) {
              this.join(channel, { order, listeners }, true);
            }
          }
          listeners.add(listener);
        }

        // Register only after reading the first list, even an empty one.
        // An array getter can throw before registration.
        if (order === undefined) {
          order = this.nextOrder++;
          this.subscribers.add(order);

          for (const [channel, listeners] of subscriptions) {
            this.join(channel, { order, listeners }, false);
          }
        }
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

/**
 * Each step of the shared Pub/Sub sessions of `RedisEventStreamBackend` and
 * `PostgresEventStreamBackend`, for tests that check runs of the code
 * against the model in `specs/lifecycle/pubsub.qnt`. The events are only
 * published while the channel has a subscriber.
 *
 * @internal The events follow the model, and can change in any version.
 */
export const pubsubTraceChannel = diagnosticsChannel.channel(
  'devmoods:express-extras:pubsub',
);

/**
 * How a `LISTEN` or `SUBSCRIBE` (`listen`), or an `UNLISTEN` or
 * `UNSUBSCRIBE` (`unlisten`), returned: `serverError` when the server
 * refused it, and `clientError` when a Postgres query failed on the client.
 */
export type PubsubTraceResult = 'ok' | 'serverError' | 'clientError';

/**
 * One step of the model. Subscribers and sessions are numbered per backend,
 * in the order they are made. The channels are the ones on the wire.
 */
export type PubsubTraceStep =
  | {
      step: 'createSubscriber' | 'createReturns' | 'resumes' | 'close';
      subscriber: number;
    }
  | { step: 'subscribe'; subscriber: number; channels: string[] }
  | { step: 'backendClose' }
  | { step: 'connectSettles'; session: number; ok: boolean }
  | { step: 'connectionFails'; session: number }
  | {
      step: 'commandReturns';
      session: number;
      command: 'listen' | 'unlisten';
      channel: string;
      result: PubsubTraceResult;
    }
  /** Something that is not in the model, like an UNLISTEN that fails. */
  | { step: 'outOfModel'; reason: string };

/** The state of the backend, and of its open session, just before the step. */
export interface PubsubTraceState {
  closed: boolean;
  /** `backend.session`, or null. */
  session: number | null;
  /** The subscribers of the session. */
  subscribers: number[];
  /** The `channels` map of the session: channel and subscribers. */
  channels: [string, number[]][];
  /** The channels in the `listens` or `subscribes` map of the session. */
  listens: string[];
  /** The commands the session sent. */
  commands: number;
}

export type PubsubTraceEvent = PubsubTraceStep & {
  backend: 'postgres' | 'redis';
  /** The backend object: one trace per backend. */
  source: object;
  state: PubsubTraceState;
};

type Trace = (step: PubsubTraceStep) => void;

interface TracedSession {
  readonly id: number;
  traceState(): Omit<PubsubTraceState, 'closed' | 'session'>;
}

function publishTrace(
  source: object,
  backend: PubsubTraceEvent['backend'],
  closed: boolean,
  session: TracedSession | undefined,
  step: PubsubTraceStep,
) {
  const event: PubsubTraceEvent = {
    ...step,
    backend,
    source,
    state: {
      closed,
      session: session?.id ?? null,
      ...(session?.traceState() ?? {
        subscribers: [],
        channels: [],
        listens: [],
        commands: 0,
      }),
    },
  };
  pubsubTraceChannel.publish(event);
}

function sessionTraceState(
  subscribers: Set<SharedSubscriber>,
  channels: Map<string, Set<SharedSubscriber>>,
  listens: Map<string, unknown>,
  commands: number,
): Omit<PubsubTraceState, 'closed' | 'session'> {
  return {
    commands,
    subscribers: [...subscribers].map((subscriber) => subscriber.id),
    channels: [...channels].map(([channel, channelSubscribers]) => [
      channel,
      [...channelSubscribers].map((subscriber) => subscriber.id),
    ]),
    listens: [...listens.keys()],
  };
}

/**
 * A command returned. One that runs when the session closes fails with the
 * connection, which the model does in the step that closes it.
 */
function traceCommandReturns(
  trace: Trace,
  session: number,
  closed: boolean,
  command: 'listen' | 'unlisten',
  channel: string,
  result: PubsubTraceResult,
) {
  if (!pubsubTraceChannel.hasSubscribers || closed) {
    return;
  }
  if (command === 'unlisten' && result !== 'ok') {
    trace({ step: 'outOfModel', reason: 'UNLISTEN or UNSUBSCRIBE failed' });
    return;
  }
  trace({ step: 'commandReturns', session, command, channel, result });
}

/** The channels of a `subscribe()` call, for the trace. */
function traceSubscribe(
  trace: Trace,
  subscriber: SharedSubscriber,
  channels: string[],
) {
  if (pubsubTraceChannel.hasSubscribers) {
    trace({
      step: 'subscribe',
      subscriber: subscriber.id,
      channels: [...new Set(channels)],
    });
  }
}

interface SharedSubscriber {
  /** For the trace. */
  id: number;
  subscriptions: Map<string, Set<Listener>>;
  closed: boolean;
  /** Why the session closed this subscriber, if it did. */
  error?: Error;
  onError?: (error: Error) => void;
}

const subscriberClosedError = () => new Error('Subscriber is closed');

/** Gives a message to the subscribers of a wire channel. */
function deliver(
  channels: Map<string, Set<SharedSubscriber>>,
  channel: string,
  message: string,
) {
  // A subscriber that joins during delivery waits for the next message.
  for (const subscriber of [...(channels.get(channel) ?? [])]) {
    if (subscriber.closed) {
      continue;
    }

    // Listeners can only be added until the subscriber closes. Stop at
    // the size the set had when this subscriber's turn began.
    const listeners = subscriber.subscriptions.get(channel)!;
    let remaining = listeners.size;

    for (const listener of listeners) {
      listener(message);
      remaining--;
      if (remaining === 0 || subscriber.closed) {
        break;
      }
    }
  }
}

/** One Redis connection in subscriber mode, shared by all open subscribers of a backend. */
class RedisSubscribeSession implements TracedSession {
  readonly id: number;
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
  private trace: Trace;
  /** For the trace. */
  private commandCount = 0;

  constructor(
    redis: RedisClient,
    onClose: () => void,
    id: number,
    trace: Trace,
  ) {
    this.id = id;
    this.onClose = onClose;
    this.trace = trace;
    this.connection = redis.duplicate();
    // Stays attached after close, so a late error is never unhandled.
    this.connection.on('error', this.onError);
    this.ready = this.connection.connect().then(
      () => {
        this.trace({ step: 'connectSettles', session: this.id, ok: true });
      },
      (error: Error) => {
        this.trace({ step: 'connectSettles', session: this.id, ok: false });
        this.close(error);
        throw this.error;
      },
    );
  }

  traceState() {
    return sessionTraceState(
      this.subscribers,
      this.channels,
      this.subscribes,
      this.commandCount,
    );
  }

  /** A SUBSCRIBE or UNSUBSCRIBE, which the trace follows to its reply. */
  private command(
    command: 'listen' | 'unlisten',
    channel: string,
    reply: Promise<unknown>,
  ) {
    this.commandCount++;
    if (pubsubTraceChannel.hasSubscribers) {
      // Before the code that awaits it, as this is attached first.
      const returns = (result: PubsubTraceResult) => () =>
        traceCommandReturns(
          this.trace,
          this.id,
          this.closed,
          command,
          channel,
          result,
        );
      reply.then(returns('ok'), returns('serverError'));
    }
    return reply;
  }

  private onMessage = (message: string, channel: string) => {
    deliver(this.channels, channel, message);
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
    this.trace({ step: 'connectionFails', session: this.id });
    logger.error(error);
    this.close(error);
  };

  addSubscriber(
    onError: ((error: Error) => void) | undefined,
    id: number,
  ): EventStreamSubscriber {
    const subscriber: SharedSubscriber = {
      id,
      subscriptions: new Map(),
      closed: false,
      onError,
    };
    this.subscribers.add(subscriber);
    return {
      subscribe: (channels, listener) =>
        this.subscribe(subscriber, channels, listener),
      close: () => {
        this.trace({ step: 'close', subscriber: id });
        this.removeSubscriber(subscriber);
      },
    };
  }

  private async subscribe(
    subscriber: SharedSubscriber,
    channels: string[],
    listener: Listener,
  ) {
    traceSubscribe(this.trace, subscriber, channels);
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
        subscribe = this.command(
          'listen',
          channel,
          this.connection.subscribe(channel, this.onMessage),
        );
        this.subscribes.set(channel, subscribe);
      }
      pending.push(subscribe);
    }
    try {
      await Promise.all(pending);
      this.trace({ step: 'resumes', subscriber: subscriber.id });
    } catch (error) {
      this.trace({ step: 'resumes', subscriber: subscriber.id });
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
          this.command(
            'unlisten',
            channel,
            this.connection.unsubscribe(channel, this.onMessage),
          ).catch((unsubscribeError: Error) => {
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
  /** Counts for the trace. */
  private sessionCount = 0;
  private subscriberCount = 0;

  constructor(redis: RedisClient) {
    this.redis = redis;
    this.keyPrefix = `${config.REDIS_KEY_PREFIX}events:`;
  }

  /** Returns how many connections got the message: one per open backend. */
  publish(channel: string, message: string) {
    return this.redis.publish(`${this.keyPrefix}${channel}`, message);
  }

  private trace: Trace = (step) => {
    if (pubsubTraceChannel.hasSubscribers) {
      publishTrace(this, 'redis', this.closed, this.session, step);
    }
  };

  async createSubscriber({
    onError,
  }: EventStreamSubscriberOptions = {}): Promise<EventStreamSubscriber> {
    const id = this.subscriberCount++;
    this.trace({ step: 'createSubscriber', subscriber: id });
    if (this.closed) {
      throw backendClosedError();
    }
    this.session ??= new RedisSubscribeSession(
      this.redis,
      () => {
        this.session = undefined;
      },
      this.sessionCount++,
      this.trace,
    );
    const session = this.session;
    const { subscribe, close } = session.addSubscriber(onError, id);
    try {
      await session.ready;
    } finally {
      this.trace({ step: 'createReturns', subscriber: id });
    }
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
    this.trace({ step: 'backendClose' });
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
class PostgresListenSession implements TracedSession {
  readonly id: number;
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
  private trace: Trace;
  /** For the trace. */
  private commandCount = 0;

  constructor(
    connect: () => Promise<ListenClient>,
    onClose: () => void,
    id: number,
    trace: Trace,
  ) {
    this.id = id;
    this.onClose = onClose;
    this.trace = trace;
    this.ready = connect().then(
      (client) => {
        this.trace({ step: 'connectSettles', session: this.id, ok: true });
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
        this.trace({ step: 'connectSettles', session: this.id, ok: false });
        this.close();
        throw error;
      },
    );
  }

  traceState() {
    return sessionTraceState(
      this.subscribers,
      this.channels,
      this.listens,
      this.commandCount,
    );
  }

  private onNotification = (notification: {
    channel: string;
    payload?: string;
  }) => {
    deliver(this.channels, notification.channel, notification.payload ?? '');
  };

  private onError = (error: Error) => {
    this.trace({ step: 'connectionFails', session: this.id });
    logger.error(error);
    this.close(error);
  };

  private onEnd = () => {
    this.trace({ step: 'connectionFails', session: this.id });
    this.close(new Error('Postgres connection ended'));
  };

  addSubscriber(
    onError: ((error: Error) => void) | undefined,
    id: number,
  ): EventStreamSubscriber {
    const subscriber: SharedSubscriber = {
      id,
      subscriptions: new Map(),
      closed: false,
      onError,
    };
    this.subscribers.add(subscriber);
    return {
      subscribe: (channels, listener) =>
        this.subscribe(subscriber, channels, listener),
      close: () => {
        this.trace({ step: 'close', subscriber: id });
        this.removeSubscriber(subscriber);
      },
    };
  }

  private async subscribe(
    subscriber: SharedSubscriber,
    channels: string[],
    listener: Listener,
  ) {
    traceSubscribe(this.trace, subscriber, channels);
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
          listen = this.query('listen', channel);
          this.listens.set(channel, listen);
        }
        try {
          await listen;
        } finally {
          this.trace({ step: 'resumes', subscriber: subscriber.id });
        }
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
  private async query(command: 'listen' | 'unlisten', channel: string) {
    const text = `${command === 'listen' ? 'LISTEN' : 'UNLISTEN'} ${escapePostgresIdentifier(channel)}`;
    this.commandCount++;
    try {
      const result = await this.client!.query(text);
      traceCommandReturns(
        this.trace,
        this.id,
        this.closed,
        command,
        channel,
        'ok',
      );
      return result;
    } catch (error) {
      const serverError = isServerError(error);
      traceCommandReturns(
        this.trace,
        this.id,
        this.closed,
        command,
        channel,
        serverError ? 'serverError' : 'clientError',
      );
      if (!this.closed && !serverError) {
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
          this.query('unlisten', channel).catch((unlistenError: Error) => {
            if (isServerError(unlistenError)) {
              logger.error(unlistenError);
            }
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
  /** Counts for the trace. */
  private sessionCount = 0;
  private subscriberCount = 0;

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

  private trace: Trace = (step) => {
    if (pubsubTraceChannel.hasSubscribers) {
      publishTrace(this, 'postgres', this.closed, this.session, step);
    }
  };

  async createSubscriber({
    onError,
  }: EventStreamSubscriberOptions = {}): Promise<EventStreamSubscriber> {
    const id = this.subscriberCount++;
    this.trace({ step: 'createSubscriber', subscriber: id });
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
      this.sessionCount++,
      this.trace,
    );
    const session = this.session;
    const subscriber = session.addSubscriber(onError, id);
    try {
      await session.ready;
    } finally {
      this.trace({ step: 'createReturns', subscriber: id });
    }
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
    this.trace({ step: 'backendClose' });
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

  return { sse, publish, close };
}
