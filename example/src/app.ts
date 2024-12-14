import { promises as fs } from 'node:fs';

import { delay, snakeToCamelCase } from '@devmoods/fetch';
import express from 'express';

import {
  type User,
  createUser,
  markUserEmailAsVerified,
  getUserById,
  getUserByEmail,
} from './db.js';
import { pingJob, postSlackMessageJob, sendEmailJob } from './jobs.js';
import { email, postgres, redis, redisCache } from './setup.js';
import {
  BadRequest,
  EmailAndPasswordAuthProvider,
  before,
  createAuth,
  createDocsRouter,
  createExpressServer,
  errorHandler,
  extractAccessTokenFromRequest,
  getLogger,
  notFound,
  route,
  sql,
  validateBody,
  validateParams,
  validateQuery,
  generateCsrfToken,
  csrf,
  PasswordlessAuthProvider,
  readEnv,
  useCspNonce,
} from '../../dist/index.js';

export const app = express();

const logger = getLogger();

export const auth = createAuth({
  redis,
  async getUserByToken(decoded) {
    return decoded as User;
  },
  providers: [
    PasswordlessAuthProvider({
      // eslint-disable-next-line @typescript-eslint/no-shadow
      getUserByEmail: async (email) => {
        return getUserByEmail(email);
      },
      async onLoginRequest(user, token) {
        logger.info('user requested login', {
          loginUrl: `${readEnv('PUBLIC_URL')}/auth/passwordless/login/${token}?email=${user.email}`,
        });
      },
    }),
    EmailAndPasswordAuthProvider({
      getUserById: async (id) => {
        return getUserById(id);
      },
      // eslint-disable-next-line @typescript-eslint/no-shadow
      async login(email, verifyPassword) {
        const user = await getUserByEmail(email);
        await verifyPassword(user.password);
        return user;
      },
      async onPasswordResetRequest(user, temporaryToken) {
        logger.info('user requested reset', {
          email: user.email,
          token: temporaryToken,
        });
      },
      async onPasswordChanged(user, newPassword) {
        logger.info('user updated password', {
          email: user.email,
          password: '*'.repeat(newPassword.length),
        });
      },
      async onEmailVerificationRequest(user, verificationToken) {
        logger.info('email verification needs resend', {
          email: user.email,
          token: verificationToken,
        });
      },
      async onEmailVerified(user) {
        await markUserEmailAsVerified(user.email);
      },
    }),
  ],
  filterUser(user) {
    return {
      id: user.id,
      name: user.name,
      email: user.email,
    };
  },
});

app.set('trust proxy', true);
app.use(before({ cookies: true, csrf: true }));
app.use('/docs', createDocsRouter(app, { version: 1 }));
app.use('/auth', auth.createRouter());

app.get(
  '/csrf',
  route((req, res) => {
    return { token: generateCsrfToken(req, res) };
  }),
);

app.get(
  '/admin',
  auth.middleware(),
  route(() => {
    return { message: 'Secret' };
  }),
);

app.get(
  '/api/posts',
  auth.middleware(false),
  route(async () => {
    const posts = await redisCache.wrap('posts', 5000, async () => {
      await delay(1000);
      return postgres.all<{ title: string }>(sql`SELECT * FROM posts`);
    });

    return [200, posts.map(snakeToCamelCase)];
  }),
);

app.post(
  '/api/users',
  validateBody({
    type: 'object',
    properties: {
      email: { type: 'string', minLength: 3 },
      password: { type: 'string', minLength: 8 },
    },
    required: ['email', 'password'],
  }),
  route<{ email: string; password: string }>(async (req) => {
    // eslint-disable-next-line @typescript-eslint/no-shadow
    const { email, password } = req.body;
    const user = await createUser({
      email,
      password,
    });

    const verificationToken = await auth.createTemporaryToken(user);
    await sendEmailJob.delay({ to: email, message: verificationToken });

    logger.info('user created', { email });

    return 200;
  }),
);

app.post(
  '/api/posts',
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

    await postSlackMessageJob.delay({
      message: `New post created with title ${title}`,
    });

    return [201, snakeToCamelCase(post!)];
  }),
);

app.put(
  '/api/posts/:id',
  route(async () => {
    return 200;
  }),
);

app.delete(
  '/api/posts/:id',
  route(async () => {
    return 204;
  }),
);

app.post(
  '/api/internal',
  csrf({ excempt: true }),
  route(() => {
    return 200;
  }),
);

app.get(
  '/paginated',
  validateQuery({
    type: 'object',
    properties: {
      limit: { type: 'integer', maximum: 50, minimum: 1 },
    },
  }),
  route(async (req) => {
    const { limit = 10 } = req.query;
    await delay(1000);
    return { limit, results: [] };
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
  route((req) => {
    const { limit = 10 } = req.params;
    return { limit, results: [] };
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

app.get(
  '/text-plain',
  route(async () => {
    return [
      200,
      'Hello World',
      { 'Content-Type': 'text/plain', 'X-Foo': 'bar' },
    ];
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

app.get(
  '/',
  route(async (req, res) => {
    const template = await fs.readFile(
      new URL('./index.html', import.meta.url),
      'utf-8',
    );

    return template
      .replaceAll('{{ csrf-token }}', generateCsrfToken(req, res))
      .replaceAll('{{ csp-nonce }}', useCspNonce());
  }),
);

export async function createServer() {
  const onShutdown = async () => {
    await Promise.all([redis.quit(), postgres.end()]);
  };

  const healthCheck = async () => {
    await Promise.all([
      redis.ping(),
      postgres.query('SELECT 1'),
      pingJob.delay(),
    ]);
  };

  const server = createExpressServer(app, {
    onShutdown,
    healthCheck,
  });

  app.use(notFound());
  app.use(errorHandler());

  return {
    app,
    async start() {
      await redis.connect();
      await server.start();
    },
  };
}
