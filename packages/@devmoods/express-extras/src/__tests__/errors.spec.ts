import { config } from '@devmoods/config';
import {
  createPostgres,
  DoesNotExistError,
  IntegrityError,
  MultipleRowsReturnedError,
  sql,
  type SqlStatement,
} from '@devmoods/postgres';

import { InvalidToken } from '../auth/errors.js';
import {
  ApiError,
  Forbidden,
  errorHandler,
  makeError,
  mapToProblem,
  logError,
  toProblem,
} from '../errors.js';
import { getLogger } from '../logger.js';
import { jsonParser, route } from '../middleware.js';
import { createRouter } from '../router.js';
import { createTestClient } from '../vitest/index.js';

test('makeError()', () => {
  const error = makeError(418);

  expect(error).toBeInstanceOf(ApiError);
  expect(error.status).toEqual(418);
  expect(error.message).toEqual("I'm a Teapot");
});

test('mapToProblem()', () => {
  expect(mapToProblem(new ApiError())).toEqual({
    status: 500,
    title: 'Internal Server Error',
    type: '/api/problems/internal-server-error',
    detail: '',
  });

  expect(mapToProblem(new ApiError('Test'))).toEqual({
    status: 500,
    title: 'Internal Server Error',
    type: '/api/problems/internal-server-error',
    detail: 'Test',
  });

  expect(mapToProblem(Forbidden('Test'))).toEqual({
    status: 403,
    title: 'Forbidden',
    type: '/api/problems/forbidden',
    detail: 'Test',
  });
});

test('mapToProblem() does not let payload override reserved fields', () => {
  expect(
    mapToProblem(
      makeError(400, 'Bad', {
        status: 200,
        type: 'x',
        title: 'y',
        detail: 'z',
        reason: 'r',
      }),
    ),
  ).toEqual({
    status: 400,
    title: 'Bad Request',
    type: '/api/problems/bad-request',
    detail: 'Bad',
    reason: 'r',
  });
});

test.each([
  [499, 499, 'Client Error'],
  [599, 599, 'Server Error'],
  [200, 500, 'Internal Server Error'],
  [399, 500, 'Internal Server Error'],
  [600, 500, 'Internal Server Error'],
  [400.5, 500, 'Internal Server Error'],
])('mapToProblem() with status %s', (input, status, title) => {
  expect(mapToProblem(makeError(input, 'Oops'))).toEqual({
    status,
    title,
    type: `/api/problems/${title.toLowerCase().replace(/ /g, '-')}`,
    detail: 'Oops',
  });
});

test('errorHandler uses ApiError status, not payload status', async () => {
  const app = createRouter();
  app.use(
    route(() => {
      throw makeError(400, 'Bad', { status: 200 });
    }),
  );
  app.use(errorHandler({ onError: () => {} }));

  const client = await createTestClient(app);
  const response = await client.get('/');

  await expect(response).toMatchResponse(400, {
    detail: 'Bad',
    status: 400,
    title: 'Bad Request',
    type: '/api/problems/bad-request',
  });
});

test.each([
  [makeError(404), 'warn'],
  [makeError(200), 'error'],
  [makeError(500), 'error'],
] as const)(
  'errorHandler() default logging for status %#',
  async (error, level) => {
    const logger = getLogger();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

    const app = createRouter();
    app.use(
      route(() => {
        throw error;
      }),
    );
    app.use(errorHandler());
    const client = await createTestClient(app);
    await client.get('/');

    expect(level === 'warn' ? warn : errorSpy).toHaveBeenCalledOnce();
    expect(level === 'warn' ? errorSpy : warn).not.toHaveBeenCalled();

    warn.mockRestore();
    errorSpy.mockRestore();
  },
);

test('DoesNotExistError', () => {
  const error = new DoesNotExistError('Hello World');

  expect(error.message).toEqual('Hello World');
  expect(error.name).toEqual('DoesNotExistError');
});

test('MultipleRowsReturnedError', () => {
  const error = new MultipleRowsReturnedError('Hello World');

  expect(error.message).toEqual('Hello World');
  expect(error.name).toEqual('MultipleRowsReturnedError');
});

test.each([
  [new IntegrityError('Duplicate'), 409, 'Conflict', 'Duplicate'],
  [new DoesNotExistError('User not found'), 404, 'Not Found', 'User not found'],
  [new Error('Message'), 500, 'Internal Server Error', ''],
  [Forbidden('Message'), 403, 'Forbidden', 'Message'],
])('convertToAPIError', async (error, status, title, detail) => {
  const onError = vi.fn();

  const app = createRouter();

  app.use(
    route(() => {
      throw error;
    }),
  );
  app.use(errorHandler({ onError }));
  const client = await createTestClient(app);
  const response = await client.get('/');

  await expect(response).toMatchResponse(status, {
    detail,
    status,
    title,
    type: expect.any(String),
  });

  expect(onError).toHaveBeenCalledWith(error);
});

test('errorHandler(onError=undefined)', async () => {
  const app = createRouter();
  app.use(
    route(() => {
      throw new Error();
    }),
  );
  app.use(errorHandler());

  const client = await createTestClient(app);
  const response = await client.get('/');

  await expect(response).toMatchResponse(500, {
    detail: '',
    status: 500,
    title: 'Internal Server Error',
    type: 'internal-error',
  });
});

test('errorHandler delegates to Express when headers are already sent', async () => {
  const onError = vi.fn();
  const app = createRouter();
  app.get('/stream', (_req, res, next) => {
    res.write('partial');
    next(new Error('stream failed'));
  });
  app.use(errorHandler({ onError }));

  const client = await createTestClient(app);
  const response = await client.get('/stream', { json: false });

  await expect(response.text()).rejects.toThrow();
  expect(onError).toHaveBeenCalledOnce();
});

test('errorHandler converts malformed JSON body-parser errors to 400 and warns instead of erroring', async () => {
  const logger = getLogger();
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

  const app = createRouter();
  app.use(jsonParser());
  app.post('/items', (_req, res) => void res.json({ ok: true }));
  app.use(errorHandler());

  const client = await createTestClient(app);
  const response = await client.post('/items', {
    headers: { 'content-type': 'application/json' },
    body: '{invalid json',
  });

  await expect(response).toMatchResponse(
    400,
    expect.objectContaining({
      status: 400,
      title: 'Bad Request',
      type: '/api/problems/bad-request',
    }),
  );
  expect(warn).toHaveBeenCalledOnce();
  expect(errorSpy).not.toHaveBeenCalled();

  warn.mockRestore();
  errorSpy.mockRestore();
});

test('errorHandler default logger warns on converted 4xx errors and handles non-Error throws', async () => {
  const logger = getLogger();
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

  const app = createRouter();
  app.get(
    '/missing',
    route(() => {
      throw new DoesNotExistError('gone');
    }),
  );
  app.get('/string-error', (_req, _res, next) => {
    next('raw string error');
  });
  app.use(errorHandler());

  const client = await createTestClient(app);

  await expect(client.get('/missing')).resolves.toMatchResponse(404);
  expect(warn).toHaveBeenCalledOnce();
  expect(errorSpy).not.toHaveBeenCalled();

  await expect(client.get('/string-error')).resolves.toMatchResponse(500);
  expect(errorSpy).toHaveBeenCalledOnce();

  warn.mockRestore();
  errorSpy.mockRestore();
});

test.each([
  [new IntegrityError('Duplicate'), 409, 'Conflict', 'Duplicate'],
  [new DoesNotExistError('Gone'), 404, 'Not Found', 'Gone'],
  [new InvalidToken('Expired'), 401, 'Unauthorized', 'Expired'],
  [Forbidden('No'), 403, 'Forbidden', 'No'],
  [
    Object.assign(new Error('Too big'), { status: 413, expose: true }),
    413,
    'Payload Too Large',
    'Too big',
  ],
  [
    Object.assign(new Error('Secret'), { status: 413, expose: false }),
    500,
    'Internal Server Error',
    '',
  ],
  [new Error('Secret'), 500, 'Internal Server Error', ''],
  ['raw string', 500, 'Internal Server Error', ''],
  [undefined, 500, 'Internal Server Error', ''],
])('toProblem(%o)', (error, status, title, detail) => {
  expect(toProblem(error)).toEqual({
    status,
    title,
    detail,
    type: expect.any(String),
  });
});

test.each([
  [new DoesNotExistError('Gone'), 'warn'],
  [makeError(500, 'Broken'), 'error'],
  [new IntegrityError('Duplicate'), 'warn'],
  [new Error('Broken'), 'error'],
] as const)('logError() logs %o at %s', (error, level) => {
  const logger = getLogger();
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

  logError(error);

  if (level === 'warn') {
    expect(warn).toHaveBeenCalledOnce();
    expect(errorSpy).not.toHaveBeenCalled();
  } else {
    expect(errorSpy).toHaveBeenCalledExactlyOnceWith(error);
    expect(warn).not.toHaveBeenCalled();
  }

  warn.mockRestore();
  errorSpy.mockRestore();
});

test('logError() logs a 4xx error with its payload', () => {
  const logger = getLogger();
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

  logError(makeError(400, 'Bad', { field: 'name' }));

  expect(warn).toHaveBeenCalledExactlyOnceWith('400: Bad', {
    reason: { field: 'name' },
  });

  warn.mockRestore();
});

test('logError() wraps a value that is not an Error', () => {
  const logger = getLogger();
  const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});

  logError('raw string');

  const [logged] = errorSpy.mock.calls[0]!;

  expect(logged).toBeInstanceOf(Error);
  expect(logged!.message).toBe('raw string');
  expect(logged!.cause).toBe('raw string');

  errorSpy.mockRestore();
});

describe('IntegrityError from Postgres', () => {
  const postgres = createPostgres({
    url: new URL('/postgres', config.POSTGRES_URL).toString(),
  });

  afterAll(() => postgres.end());

  /** Runs `change` on a table with a row that has a secret. */
  const getError = (change: SqlStatement) =>
    postgres
      .transaction(async () => {
        await postgres.query(sql`
          CREATE TEMP TABLE people (
            email text NOT NULL UNIQUE,
            age integer CHECK (age > 0),
            password text
          ) ON COMMIT DROP
        `);
        await postgres.query(sql`
          INSERT INTO people
          VALUES ('ola@example.com', 20, 'secret-hash'),
            ('kari@example.com', 20, 'secret-hash')
        `);
        await postgres.query(change);
      })
      .then(
        () => expect.unreachable('the change must fail'),
        (error: unknown) => error as IntegrityError,
      );

  test.each([
    [
      'CHECK',
      sql`UPDATE people SET age = -1 WHERE email = 'ola@example.com'`,
      'secret-hash',
      'new row for relation "people" violates check constraint "people_age_check"',
    ],
    [
      'NOT NULL',
      sql`UPDATE people SET email = NULL WHERE email = 'ola@example.com'`,
      'secret-hash',
      'null value in column "email" of relation "people" violates not-null constraint',
    ],
    [
      'UNIQUE',
      sql`UPDATE people SET email = 'kari@example.com' WHERE email = 'ola@example.com'`,
      'kari@example.com',
      'duplicate key value violates unique constraint "people_email_key"',
    ],
  ])(
    'the answer and the log have no values from the row (%s)',
    async (_name, change, value, detail) => {
      const warn = vi.spyOn(getLogger(), 'warn').mockImplementation(() => {});
      const error = await getError(change);
      const app = createRouter();
      app.get('/', () => {
        throw error;
      });
      app.use(errorHandler());
      const client = await createTestClient(app);

      const response = await client.get('/');

      // Else the test shows nothing: the value must be in the error
      expect(error).toBeInstanceOf(IntegrityError);
      expect(error.message).toContain(value);
      expect(error.detail).toContain(value);
      await expect(response).toMatchResponse(409, {
        status: 409,
        title: 'Conflict',
        type: '/api/problems/conflict',
        detail,
      });
      expect(warn).toHaveBeenCalledExactlyOnceWith(`409: ${detail}`, {
        reason: {},
      });
    },
  );
});

test('an IntegrityError from the app keeps its own message', () => {
  const error = new IntegrityError('That name is taken', {
    detail: 'Key (name)=(Ola) already exists.',
  });

  expect(toProblem(error)).toMatchObject({
    status: 409,
    detail: 'That name is taken',
  });
});
