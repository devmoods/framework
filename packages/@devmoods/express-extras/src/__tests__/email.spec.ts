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
