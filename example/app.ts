import http from 'http';

import express from 'express';

import {
  ApiError,
  BadRequest,
  DoesNotExistError,
  after,
  attachSentryClientToLoggers,
  before,
  createAuth,
  createEmail,
  createPostgres,
  createRedis,
  createSentry,
  createSlack,
  envPort,
  errorHandler,
  extractAccessTokenFromRequest,
  getLogger,
  hashPassword,
  listRoutes,
  route,
  sql,
  validateBody,
  validateParams,
  validateQuery,
} from '../src/index.js';
import { delay } from '@devmoods/fetch';

export const app = express();
export const server = http.createServer(app);
export const sentry = createSentry();

attachSentryClientToLoggers(sentry.client);

sentry.init(app);

export const logger = getLogger();

export const email = createEmail({
  host: process.env.EMAIL_HOST,
  user: process.env.EMAIL_USER,
  pass: process.env.EMAIL_PASS,
  senderName: process.env.EMAIL_SENDER_NAME || '',
  senderAddress: process.env.EMAIL_SENDER_ADDRESS || '',
});

export const postgres = createPostgres({
  onError: (err) => {
    logger.error(err);
    sentry.client.captureException(err);
  },
});

export const redis = createRedis({
  onError: (err) => {
    logger.error(err);
    sentry.client.captureException(err);
  },
});

export const slack = createSlack();

interface User {
  id: number;
  name: string;
  password: string;
  email: string;
}

async function getUser(email: string): Promise<User> {
  const USERS = new Map<string, User>();

  USERS.set('test@example.com', {
    id: 1,
    name: 'Test User',
    email: 'test@example.com',
    // For demo
    password: await hashPassword('123456'),
  });

  const user = USERS.get(email);
  if (!user) {
    throw new DoesNotExistError(`User with email ${email} does not exist`);
  }

  return user;
}

export const auth = createAuth<User>({
  redis,
  async getUserByToken(decoded) {
    return decoded as User;
  },
  methods: {
    async emailAndPassword(email, verifyPassword) {
      const user = await getUser(email);
      await verifyPassword(user.password);
      return user;
    },
  },
  filterUser(user) {
    return {
      id: user.id,
      name: user.name,
      email: user.email,
    };
  },
  async onResetRequested(user, temporaryToken) {
    logger.info('user requested reset', {
      email: user.email,
      token: temporaryToken,
    });
  },
  async onPasswordChanged(user, newPassword) {
    logger.info('user updated password', {
      email: user.email,
      // FOR DEMO ONLY: Never log pw:)
      password: newPassword,
    });
  },
});

app.set('port', envPort());
app.use(before());

app.use('/auth', auth.createRouter());

app.get(
  '/docs',
  route(() => {
    return {
      routes: listRoutes(app),
      env: JSON.parse(JSON.stringify(process.env)),
    };
  }),
);

app.get(
  '/',
  auth.middleware(false),
  route(async () => {
    const posts = await postgres.all<{ title: string }>(
      sql`SELECT * FROM posts`,
    );

    await redis.set('foo', 'bar');

    logger.info('Hello World');

    return [200, posts];
  }),
);

app.post(
  '/posts',
  validateBody({
    type: 'object',
    properties: {
      title: { type: 'string', minLength: 3 },
      content: { type: 'string', minLength: 3 },
    },
    required: ['title', 'content'],
  }),
  route(async ({ body: { title, content } }) => {
    const post = await postgres.transaction(async (tx) => {
      const result = await tx.first<{
        id: number;
        title: string;
        content: string;
      }>(sql`
        INSERT INTO posts (title, content)
        VALUES (${title}, ${content})
        RETURNING *
      `);

      return result;
    });

    slack.postMessage(`New post created with title ${title}`);

    return [201, post];
  }),
);

app.get(
  '/paginated',
  validateQuery({
    type: 'object',
    properties: {
      limit: { type: 'integer', maximum: 50 },
    },
  }),
  route(async () => {
    await delay(1000);
    return [];
  }),
);

app.get(
  '/params/:limit',
  validateParams({
    type: 'object',
    properties: {
      limit: { type: 'integer', maximum: 50 },
    },
  }),
  route(() => {
    return [];
  }),
);

app.get(
  '/return-status-code',
  route(() => {
    return 202;
  }),
);

app.get(
  '/auth-header',
  route(async (req) => {
    try {
      return [
        200,
        {
          token: extractAccessTokenFromRequest(req),
        },
      ];
    } catch (error: any) {
      throw BadRequest(`invalid token: ${error.message}`);
    }
  }),
);

app.post(
  '/email',
  route(async () => {
    await email.send({
      to: 'test@koren.im',
      subject: 'Hello World',
      message: 'Hi',
    });

    return 201;
  }),
);

app.use(after());
app.use(
  errorHandler({
    onError(error) {
      if (error instanceof ApiError && error.status && error.status < 500) {
        logger.warn(error.message, { error });
      } else {
        logger.error(error);
      }
    },
  }),
);

export async function healthCheck() {
  await Promise.all([redis.ping(), postgres.query('SELECT 1')]);
}

export async function onShutdown() {
  await Promise.all([redis.quit(), postgres.end()]);
}
