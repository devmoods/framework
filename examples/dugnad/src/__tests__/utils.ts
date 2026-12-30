import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { type AddressInfo } from 'node:net';

import { sql } from '@devmoods/express-extras';
import {
  createTestClient,
  runPostgresJobs,
} from '@devmoods/express-extras/vitest';

import { auth } from '../api/auth.js';
import { app } from '../api/index.js';
import * as appJobs from '../api/jobs.js';
import { email, postgres } from '../api/setup.js';
import { getOrCreateUserByEmail, type User } from '../api/users.js';

export async function createUser(name = 'Test User') {
  const user = (await getOrCreateUserByEmail(`${randomUUID()}@example.com`))!;
  await postgres.query(
    sql`UPDATE users SET name = ${name} WHERE id = ${user.id}`,
  );
  return { ...user, name };
}

/**
 * Runs the jobs the test added since the last call, and returns the emails
 * they sent. A job from a transaction that was rolled back sends nothing.
 */
export async function takeEmails() {
  const send = vi.spyOn(email, 'send').mockResolvedValue();
  await runPostgresJobs(postgres, { jobs: Object.values(appJobs) });

  const emails = send.mock.calls.map(([sent]) => sent);
  send.mockRestore();
  return emails;
}

/**
 * One request at a time: they share the transaction of the test.
 */
let lastRequest: Promise<unknown> = Promise.resolve();

function inTurn<T>(request: () => Promise<T>): Promise<T> {
  const result = lastRequest.then(request);
  lastRequest = result.catch(() => {});
  return result;
}

export interface FateOperation {
  kind: 'byId' | 'list' | 'query' | 'mutation';
  name?: string;
  type?: string;
  ids?: string[];
  /** The arguments of the root, for a list or a query. */
  args?: Record<string, unknown>;
  input?: unknown;
  select?: string[];
  /** The arguments of fields, by path, like `{ tasks: { first: 2 } }`. */
  selectionArgs?: Record<string, Record<string, unknown>>;
}

export type FateResult<T = any> =
  | { id: string; ok: true; data: T }
  | {
      id: string;
      ok: false;
      error: { code: string; message: string; issues?: unknown };
    };

export async function createApp() {
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  const { port } = server.address() as AddressInfo;

  return {
    url: `http://localhost:${port}`,
    /** How many connections the server has open. */
    openConnections: () =>
      new Promise<number>((resolve, reject) =>
        server.getConnections((error, count) =>
          error ? reject(error) : resolve(count),
        ),
      ),
    /** A browser, with or without somebody logged in. */
    async open(user?: User) {
      const client = await createTestClient(server, {
        retryOn: () => () => false,
      });
      const { jsonData } = await client.get<{ token: string }>('/api/v1/csrf');
      const headers: Record<string, string> = {
        'X-CSRF-Token': jsonData!.token,
      };
      if (user) {
        const { token } = await auth.createSession(user);
        headers['Authorization'] = `Bearer ${token}`;
      }

      /** Sends operations like the fate client does, in one request. */
      const fate = async (...operations: FateOperation[]) => {
        const response = await inTurn(() =>
          client.post<{ version: number; results: FateResult[] }>(
            '/api/v1/fate',
            {
              headers,
              body: JSON.stringify({
                version: 4,
                operations: operations.map((operation, index) => ({
                  select: [],
                  ...operation,
                  id: String(index + 1),
                })),
              }),
            },
          ),
        );
        return response;
      };

      /** One operation. Throws with the error when it fails. */
      const one = async <T = any>(operation: FateOperation): Promise<T> => {
        const response = await fate(operation);
        if (response.status !== 200) {
          throw new Error(
            `fate answered ${response.status}: ${JSON.stringify(response.jsonData)}`,
          );
        }
        const [result] = response.jsonData!.results;
        if (!result!.ok) {
          throw Object.assign(new Error(result!.error.message), result!.error);
        }
        return result!.data as T;
      };

      return {
        headers,
        client,
        fate,
        query: <T = any>(
          name: string,
          select: string[],
          args?: object,
          selectionArgs?: FateOperation['selectionArgs'],
        ) =>
          one<T>({
            kind: 'query',
            name,
            select,
            args: args as never,
            selectionArgs,
          }),
        list: <T = any>(name: string, select: string[], args?: object) =>
          one<T>({ kind: 'list', name, select, args: args as never }),
        byId: <T = any>(
          type: string,
          ids: string[],
          select: string[],
          selectionArgs?: FateOperation['selectionArgs'],
        ) => one<T>({ kind: 'byId', type, ids, select, selectionArgs }),
        mutate: <T = any>(
          name: string,
          input: unknown,
          select: string[] = [],
          selectionArgs?: FateOperation['selectionArgs'],
        ) => one<T>({ kind: 'mutation', name, input, select, selectionArgs }),
        /** For the fate client, with the headers of the browser. */
        fetch: ((url, init) =>
          inTurn(() => {
            const merged = new Headers(init?.headers);

            for (const [key, value] of Object.entries(headers)) {
              merged.set(key, value);
            }
            return client.fetch(String(url), { ...init, headers: merged });
          })) satisfies typeof fetch,
      };
    },
  };
}

export type Browser = Awaited<
  ReturnType<Awaited<ReturnType<typeof createApp>>['open']>
>;

/** A project with `owner` on it, and the others as members. */
export async function createProject(owner: Browser, ...members: User[]) {
  const project = await owner.mutate<{ id: string }>(
    'project.create',
    { title: 'Spring dugnad' },
    ['id'],
  );

  for (const member of members) {
    await owner.mutate('project.invite', {
      projectId: project.id,
      email: member.email,
    });
  }
  return project.id;
}
