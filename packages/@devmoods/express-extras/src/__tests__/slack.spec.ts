import * as http from 'node:http';
import { type AddressInfo } from 'node:net';
import { inspect } from 'node:util';

import { jobErrorText } from '../jobs.js';
import { createLoggerFactory } from '../logger.js';
import { createSlack, SlackError } from '../slack.js';

// Not a real webhook. No test here sends anything to Slack.
const secret = 'T00000000/B00000000/synthetic-secret';
const webhookUrl = `https://hooks.slack.com/services/${secret}`;

test('slack', async () => {
  const slack = createSlack();
  await slack.postMessage('Hello World');
});

test('slack real', async () => {
  const data = { data: '12345' };

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(data));
  });

  server.listen(0);
  const port = (server.address() as AddressInfo).port;

  const slack = createSlack({
    dryRun: false,
    webhookUrl: `http://localhost:${port}`,
  });

  const response = await slack.postMessage('Hello World');

  expect(response).toEqual(data);
});

test('slack error', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end();
  });

  server.listen(0);
  const port = (server.address() as AddressInfo).port;

  const slack = createSlack({
    dryRun: false,
    webhookUrl: `http://localhost:${port}`,
  });

  const post = () => slack.postMessage('Hello World');

  await expect(post()).rejects.toThrow(
    'Slack: the webhook answered with HTTP 500',
  );
});

test('slack throws clearly when webhookUrl is missing and dryRun is false', async () => {
  const slack = createSlack({ dryRun: false, webhookUrl: '' });

  await expect(slack.postMessage('Hello World')).rejects.toThrow(
    'Slack: missing webhook URL',
  );
});

describe('the webhook URL stays secret', () => {
  /** Everything a log, Sentry or a job backend could read from the error. */
  function textOf(error: unknown) {
    return [
      inspect(error, { depth: Infinity, showHidden: true, getters: true }),
      JSON.stringify(error),
      String(error),
      jobErrorText(error),
    ].join('\n');
  }

  async function postAndFail(url = webhookUrl) {
    const captured: (Error | null)[] = [];
    const lines: Record<string, any>[] = [];
    const logs = createLoggerFactory({
      level: 'info',
      outputs: [
        {
          captureError: (error) => captured.push(error),
          write: (line) => lines.push(line) > 0,
        },
      ],
    });
    const slack = createSlack({ dryRun: false, webhookUrl: url });

    const error = await logs.run(() =>
      slack.postMessage('Private message').then(
        () => expect.unreachable('postMessage() did not reject'),
        (reason: unknown) => reason,
      ),
    );

    return { error, captured, lines };
  }

  type Failure = Awaited<ReturnType<typeof postAndFail>>;

  function expectSafe({ error, captured, lines }: Failure) {
    expect(error).toBeInstanceOf(SlackError);
    expect(error).not.toHaveProperty('cause');
    expect(error).not.toHaveProperty('request');
    expect(error).not.toHaveProperty('response');

    // Logged once, and the same safe error goes to Sentry
    expect(captured).toEqual([error]);
    expect(captured[0]).toBe(error);
    expect(lines).toHaveLength(1);

    const seen = [textOf(error), JSON.stringify(lines)].join('\n');

    expect(seen).toContain('SlackError');
    expect(seen).not.toContain('synthetic-secret');
    expect(seen).not.toContain('hooks.slack.com');
    expect(seen).not.toContain('Private message');
    expect(seen).not.toContain('response body');
  }

  test.each([400, 404, 500])('when Slack answers with %i', async (status) => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      const response = new Response(`response body ${webhookUrl}`, {
        status,
        statusText: webhookUrl,
      });
      Object.defineProperty(response, 'url', { value: webhookUrl });
      return response;
    });

    const failure = await postAndFail();

    expectSafe(failure);

    expect(failure.error).toMatchObject({
      message: `Slack: the webhook answered with HTTP ${status}`,
      httpStatus: status,
    });
  });

  test('when the request fails, with the code of the failure', async () => {
    const cause = Object.assign(new Error(`connect ${webhookUrl}`), {
      code: 'ECONNREFUSED',
    });
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      new TypeError(`fetch failed ${webhookUrl}`, { cause }),
    );

    const failure = await postAndFail();

    expectSafe(failure);

    expect(failure.error).toMatchObject({
      message: 'Slack: the request to the webhook failed (ECONNREFUSED)',
      httpStatus: undefined,
    });
  });

  test.each([
    ['an error without a cause', new TypeError(webhookUrl)],
    [
      'a code that is not a plain code',
      new TypeError(webhookUrl, { cause: { code: webhookUrl } }),
    ],
    ['a thrown string', webhookUrl],
    ['a thrown undefined', undefined],
  ])('when the request fails with %s', async (_name, reason) => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(reason);

    const failure = await postAndFail();

    expectSafe(failure);

    expect(failure.error).toMatchObject({
      message: 'Slack: the request to the webhook failed',
      httpStatus: undefined,
    });
  });

  test('when a good answer breaks off', async () => {
    const body = new ReadableStream({
      start: (controller) => controller.error(new Error(webhookUrl)),
    });
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(body));

    const failure = await postAndFail();

    expectSafe(failure);

    expect(failure.error).toMatchObject({
      message: 'Slack: the request to the webhook failed',
      httpStatus: undefined,
    });
  });

  test('when the URL is not valid', async () => {
    // Fails before anything is sent: there is no `https://`
    const failure = await postAndFail(`hooks.slack.com/services/${secret}`);

    expectSafe(failure);

    expect(failure.error).toMatchObject({
      message: 'Slack: the request to the webhook failed (ERR_INVALID_URL)',
    });
  });
});

test('blocks that are not JSON throw their own error', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch');
  const slack = createSlack({ dryRun: false, webhookUrl });

  await expect(slack.postMessage('Hello', [1n])).rejects.toThrow('BigInt');
  expect(fetch).not.toHaveBeenCalled();
});
