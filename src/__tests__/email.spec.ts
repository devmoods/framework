import { expect, test, vi } from 'vitest';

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
  const email = createEmail({
    senderAddress: 'test@example.com',
    senderName: 'Test',
  });

  expect(email.outbox.at(-1)).toEqual(undefined);

  await email.send({
    to: 'test2@example.com',
    message: 'Hello World',
    subject: 'Test',
  });

  expect(email.outbox.at(-1)).toEqual({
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

  expect(email.outbox.length).toEqual(5);
});
