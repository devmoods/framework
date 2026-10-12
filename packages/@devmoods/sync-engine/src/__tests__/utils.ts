import { createServer, type Server } from 'node:http';
import { type AddressInfo } from 'node:net';

import {
  createPostgres,
  errorHandler,
  type EventStreamBackend,
  Unauthorized,
} from '@devmoods/express-extras';
import { type } from 'arktype';
import express from 'express';
import { inject } from 'vitest';

import { createSyncEngine, type SyncEngineOptions } from '../server.js';

export const postgres = createPostgres({ url: inject('connectionString') });

export interface Context {
  userId: string | null;
}

export const entities = {
  projects: {
    table: 'projects',
    id: type('string.uuid'),
    fields: { name: type('0 < string <= 50') },
    defaults: (context: Context) => ({ created_by: context.userId }),
  },
  tasks: {
    table: 'tasks',
    fields: {
      projectId: type('string.uuid | null'),
      title: type('string'),
      done: type('boolean'),
      dueAt: type('string.date.iso | null'),
    },
    parent: { entity: 'projects', field: 'projectId' },
  },
  subtasks: {
    table: 'subtasks',
    fields: { taskId: type('string'), title: type('string') },
    parent: { entity: 'tasks', field: 'taskId' },
  },
};

export function createTestEngine(
  options: Partial<SyncEngineOptions<Context, typeof entities>> = {},
) {
  return createSyncEngine({
    postgres,
    entities,
    authorize: ({ req }) => {
      const userId = req.get('x-user');
      if (!userId) {
        throw Unauthorized();
      }
      return { userId };
    },
    ...options,
  });
}

/** Serves the engine at `/sync` on a random port. */
export async function serve(engine: ReturnType<typeof createTestEngine>) {
  const app = express();
  app.use(express.json());
  app.use('/sync', engine.router.getRouter());
  app.use(errorHandler());
  const server: Server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://localhost:${port}/sync`,
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** A backend whose publish fails, to show that changes are saved anyway. */
export const brokenBackend: EventStreamBackend = {
  publish: () => Promise.reject(new Error('Redis is down')),
  createSubscriber: () => Promise.reject(new Error('Redis is down')),
};

export const id = () => crypto.randomUUID();
