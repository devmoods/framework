import { request as httpRequest } from 'node:http';

import { type createTestEngine } from './utils.js';

import { createSyncClient, type SyncClientOptions } from '../client.js';
import { type InferEntities } from '../server.js';

export type TestEntities = InferEntities<ReturnType<typeof createTestEngine>>;

/** Local storage for one browser profile. */
export class MemoryStorage {
  values = new Map<string, string>();

  get length() {
    return this.values.size;
  }

  key(index: number) {
    return [...this.values.keys()][index] ?? null;
  }

  getItem(key: string) {
    return this.values.get(key) ?? null;
  }

  setItem(key: string, value: string) {
    this.values.set(key, value);
  }

  removeItem(key: string) {
    this.values.delete(key);
  }
}

export class FakeEventSource extends EventTarget {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;
  static instances: FakeEventSource[] = [];

  readyState = FakeEventSource.CONNECTING;
  url: string;
  init?: EventSourceInit;

  constructor(url: string, init?: EventSourceInit) {
    super();
    this.url = url;
    this.init = init;
    FakeEventSource.instances.push(this);
  }

  close() {
    this.readyState = FakeEventSource.CLOSED;
  }

  emit(type: 'open' | 'data' | 'heartbeat' | 'error', data?: string) {
    if (type === 'open') {
      this.readyState = FakeEventSource.OPEN;
    }
    this.dispatchEvent(Object.assign(new Event(type), { data }));
  }
}

const nodeLocks = navigator.locks;

/** Stubs the browser globals the client uses. */
export function stubBrowser({ locks = true } = {}) {
  const storage = new MemoryStorage();
  const window = new EventTarget();
  const browserNavigator = {
    onLine: true,
    locks: locks ? nodeLocks : undefined,
  } as { onLine: boolean; locks: LockManager | undefined };
  FakeEventSource.instances = [];
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('window', window);
  vi.stubGlobal('navigator', browserNavigator);
  vi.stubGlobal('EventSource', FakeEventSource);
  return {
    storage,
    window,
    navigator: browserNavigator,
    setOnline(online: boolean) {
      browserNavigator.onLine = online;
      window.dispatchEvent(new Event(online ? 'online' : 'offline'));
    },
    /** What another tab's write looks like to this one. */
    storageEvent(key: string | null) {
      window.dispatchEvent(Object.assign(new Event('storage'), { key }));
    },
  };
}

/**
 * Sends a request with `node:http`. Node's fetch stops after a few requests
 * when `setTimeout` is faked, and the tests fake it to control scheduled syncs.
 */
export function send(
  url: URL,
  init: { method: string; headers: Record<string, string>; body?: string },
) {
  return new Promise<Response>((resolve, reject) => {
    const request = httpRequest(
      url,
      { method: init.method, headers: init.headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () =>
          resolve(
            new Response(chunks.length ? Buffer.concat(chunks) : null, {
              status: response.statusCode,
            }),
          ),
        );
      },
    );
    request.on('error', reject);
    request.end(init.body);
  });
}

export interface RecordedRequest {
  method: string;
  url: URL;
  body?: any;
}

/**
 * A client whose requests are recorded and sent as `user`. `intercept` can
 * answer a request instead of the server.
 */
export function createTestClient(
  options: Partial<SyncClientOptions> & { url: string; user?: string },
) {
  const requests: RecordedRequest[] = [];
  const errors: unknown[] = [];
  const rejections: string[] = [];
  const test = {
    intercept: undefined as
      | ((
          request: RecordedRequest,
        ) => Response | undefined | Promise<Response | undefined>)
      | undefined,
  };
  const client = createSyncClient<TestEntities>({
    name: 'test',
    events: false,
    onError: (error) => errors.push(error),
    onReject: (_operation, reason) => rejections.push(reason),
    fetch: async (input, init) => {
      const request: RecordedRequest = {
        method: init?.method ?? 'GET',
        url: new URL(String(input)),
        body:
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      requests.push(request);
      const response = await test.intercept?.(request);
      return (
        response ??
        send(request.url, {
          method: request.method,
          headers: {
            ...(init?.headers as Record<string, string>),
            'x-user': options.user ?? 'alice',
          },
          body: init?.body as string | undefined,
        })
      );
    },
    ...options,
  });
  return Object.assign(client, { requests, errors, rejections, test });
}
