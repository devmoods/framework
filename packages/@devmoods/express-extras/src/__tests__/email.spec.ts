import { overrideConfig } from '@devmoods/config';
import * as nodemailer from 'nodemailer';

import { config as defs } from '../config.js';
import { createEmail } from '../email.js';

vi.mock('nodemailer', () => {
  const createTransport = vi.fn(() => ({
    sendMail: vi.fn((opts: unknown) => opts),
  }));

  return {
    createTransport,
  };
});

test('email', async () => {
  const outbox: Record<string, any>[] = [];
  const email = createEmail({
    senderAddress: 'test@example.com',
    senderName: 'Test',
    onEmailSent(payload) {
      outbox.push(payload);
    },
  });

  expect(outbox.at(-1)).toEqual(undefined);

  await email.send({
    to: 'test2@example.com',
    message: 'Hello World',
    subject: 'Test',
  });

  expect(outbox.at(-1)).toEqual({
    to: 'test2@example.com',
    from: 'Test <test@example.com>',
    text: 'Hello World',
    subject: 'Test',
  });

  for (let i = 0; i < 5; i++) {
    await email.send({
      to: 'test2@example.com',
      message: 'Hello World',
      subject: `Test ${i}`,
    });
  }

  expect(outbox.length).toEqual(6);
});

test('createEmail missing sender name or address', () => {
  expect(() => createEmail({ senderAddress: '', senderName: '' })).toThrow(
    'Email: missing sender name or address',
  );
});

test('createEmail missing sender address', () => {
  expect(() => createEmail({ senderName: 'Test', senderAddress: '' })).toThrow(
    'Email: missing sender name or address',
  );
});

test('createEmail missing sender name', () => {
  expect(() =>
    createEmail({ senderName: '', senderAddress: 'test@example.com' }),
  ).toThrow('Email: missing sender name or address');
});

test('createEmail empty user and pass', () => {
  expect(() =>
    createEmail({ user: '', pass: '', senderAddress: '', senderName: '' }),
  ).toThrow('Email: missing sender name or address');
});

test('createEmail user and pass', () => {
  createEmail({
    senderAddress: 'test@example.com',
    senderName: 'Test',
    user: 'user',
    pass: 'pass',
  });
});

test('createEmail requires TLS in production', () => {
  vi.stubEnv('NODE_ENV', 'production');
  onTestFinished(() => void vi.unstubAllEnvs());
  onTestFinished(
    overrideConfig({
      EMAIL_REQUIRE_TLS: defs.EMAIL_REQUIRE_TLS.parse(undefined),
    }),
  );

  createEmail();

  expect(nodemailer.createTransport).toHaveBeenLastCalledWith(
    expect.objectContaining({
      options: expect.objectContaining({ requireTLS: true }),
    }),
  );

  createEmail({ requireTLS: false });

  expect(nodemailer.createTransport).toHaveBeenLastCalledWith(
    expect.objectContaining({
      options: expect.objectContaining({ requireTLS: false }),
    }),
  );
});

test('createEmail does not require TLS outside production', () => {
  createEmail();

  expect(nodemailer.createTransport).toHaveBeenLastCalledWith(
    expect.objectContaining({
      options: expect.objectContaining({ requireTLS: false }),
    }),
  );
});

test.each([
  [465, true],
  [587, false],
  [1025, false],
])('createEmail port %i uses secure: %s', (port, secure) => {
  createEmail({ port });

  expect(nodemailer.createTransport).toHaveBeenLastCalledWith(
    expect.objectContaining({
      options: expect.objectContaining({ port, secure }),
    }),
  );
});

test.each([
  ['production', undefined, true],
  ['production', 'false', false],
  ['development', undefined, false],
  ['development', 'true', true],
])('NODE_ENV=%s EMAIL_REQUIRE_TLS=%s is %s', (nodeEnv, raw, expected) => {
  vi.stubEnv('NODE_ENV', nodeEnv);
  onTestFinished(() => void vi.unstubAllEnvs());

  expect(defs.EMAIL_REQUIRE_TLS.parse(raw)).toEqual(expected);
});
