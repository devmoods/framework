import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';

import { createEmail } from '../email.js';

interface Session {
  user?: string;
  recipients: string[];
  /** The number of emails the server got in full. */
  emails: number;
  quit: boolean;
  socket: Socket;
}

/**
 * Changes what the server does with a line from the client, or with `.`, the
 * end of an email. Return true when the server should not answer as usual.
 */
type Answer = (line: string, session: Session) => boolean | Promise<boolean>;

/** A small SMTP server without TLS. Returns the sessions, oldest first. */
async function startSmtp(answer: Answer = () => false) {
  const sessions: Session[] = [];

  const server = createServer((socket) => {
    const session: Session = { recipients: [], emails: 0, quit: false, socket };
    sessions.push(session);

    let buffer = '';
    let inEmail = false;

    const onLine = async (line: string) => {
      if (inEmail && line !== '.') {
        return;
      }
      if (line === '.') {
        inEmail = false;
        session.emails += 1;
      }
      if (await answer(line, session)) {
        return;
      }

      const [command, , credentials] = line.split(' ');
      switch (command) {
        case 'EHLO':
          socket.write('250-test\r\n250 AUTH PLAIN\r\n');
          break;
        case 'AUTH':
          session.user = Buffer.from(credentials!, 'base64')
            .toString()
            .split('\0')[1]!;
          socket.write('235 ok\r\n');
          break;
        case 'RCPT':
          session.recipients.push(/<(.*)>/.exec(line)![1]!);
          socket.write('250 ok\r\n');
          break;
        case 'DATA':
          inEmail = true;
          socket.write('354 go\r\n');
          break;
        case 'QUIT':
          session.quit = true;
          socket.end('221 bye\r\n');
          break;
        default:
          socket.write('250 ok\r\n');
      }
    };

    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\r\n');
      buffer = lines.pop()!;

      for (const line of lines) {
        void onLine(line);
      }
    });
    socket.write('220 test\r\n');
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  onTestFinished(() => {
    for (const { socket } of sessions) {
      socket.destroy();
    }
    server.close();
  });

  const email = createEmail({
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    user: 'app',
    pass: 'secret',
  });

  const send = (
    to: string,
    options?: { auth: { user: string; pass: string } },
  ) => email.send({ to, subject: 'Hi', message: 'Hello', ...options });

  return { sessions, send, transporter: email.transporter };
}

test('emails in a row use one connection, and log in once', async () => {
  let logins = 0;
  const { sessions, send } = await startSmtp((line) => {
    logins += line.startsWith('AUTH') ? 1 : 0;
    return false;
  });

  await send('a@example.com');
  await send('b@example.com');
  await send('c@example.com');

  expect(sessions).toMatchObject([
    {
      user: 'app',
      recipients: ['a@example.com', 'b@example.com', 'c@example.com'],
      emails: 3,
    },
  ]);
  expect(logins).toEqual(1);
});

test('emails sent at once do not wait for each other', async () => {
  const all = Promise.withResolvers<void>();
  let waiting = 0;
  const { sessions, send } = await startSmtp(async (line) => {
    if (line === '.') {
      waiting += 1;
      if (waiting === 10) {
        all.resolve();
      }
      await all.promise;
    }
    return false;
  });

  await Promise.all(
    Array.from({ length: 10 }, (_, i) => send(`${i}@example.com`)),
  );

  expect(sessions.map(({ emails }) => emails)).toEqual(Array(10).fill(1));
});

test('a connection is closed when it has no email to send', async () => {
  const { sessions, send } = await startSmtp();
  await send('a@example.com');

  await once(sessions[0]!.socket, 'close');

  expect(sessions).toMatchObject([{ emails: 1, quit: true }]);

  await send('b@example.com');

  expect(sessions).toMatchObject([{ emails: 1 }, { emails: 1 }]);
});

test('transporter.close() closes the connection at once, and then send throws', async () => {
  const { sessions, send, transporter } = await startSmtp();
  await send('a@example.com');
  const closed = once(sessions[0]!.socket, 'close');

  transporter.close();
  await closed;

  // It did not wait to be idle: then it says QUIT
  expect(sessions).toMatchObject([{ emails: 1, quit: false }]);
  await expect(send('b@example.com')).rejects.toThrow(
    'Connection pool was closed',
  );
});

test('an email with its own auth does not use the login of the app', async () => {
  const { sessions, send } = await startSmtp();

  await send('a@example.com');
  await send('b@example.com', { auth: { user: 'other', pass: 'secret' } });
  await send('c@example.com');

  const users = sessions.flatMap(({ user, recipients }) =>
    recipients.map((to) => `${to} ${user}`),
  );

  expect(users.toSorted()).toEqual([
    'a@example.com app',
    'b@example.com other',
    'c@example.com app',
  ]);
});

test('an email is sent on a new connection when the server closed the old one', async () => {
  const { sessions, send } = await startSmtp();
  await send('a@example.com');

  const { socket } = sessions[0]!;
  socket.end();
  await once(socket, 'close');
  await send('b@example.com');

  expect(sessions).toMatchObject([
    { recipients: ['a@example.com'], emails: 1 },
    { recipients: ['b@example.com'], emails: 1 },
  ]);
});

test('an email is sent on a new connection when the server takes no more on the old one', async () => {
  const { sessions, send } = await startSmtp((line, { socket, emails }) => {
    if (line.startsWith('MAIL') && emails === 1) {
      socket.end('421 too many emails\r\n');
      return true;
    }
    return false;
  });

  await send('a@example.com');
  await send('b@example.com');

  expect(sessions).toMatchObject([
    { recipients: ['a@example.com'], emails: 1 },
    { recipients: ['b@example.com'], emails: 1 },
  ]);
});

test('send throws, and does not send twice, when the server got the email but did not answer', async () => {
  let sent = false;
  const { sessions, send } = await startSmtp((line, { socket }) => {
    if (line === '.' && sent) {
      socket.destroy();
      return true;
    }
    return false;
  });
  await send('a@example.com');
  sent = true;

  await expect(send('b@example.com')).rejects.toThrow();

  const recipients = sessions.flatMap((session) => session.recipients);

  expect(recipients).toEqual(['a@example.com', 'b@example.com']);
});

test('send throws when the server refuses the email, and the next one is sent', async () => {
  const { sessions, send } = await startSmtp((line, { socket }) => {
    if (line.startsWith('RCPT') && line.includes('gone@')) {
      socket.write('550 no such user\r\n');
      return true;
    }
    return false;
  });

  await expect(send('gone@example.com')).rejects.toMatchObject({
    command: 'RCPT TO',
    response: '550 no such user',
    responseCode: 550,
  });

  await send('a@example.com');

  expect(sessions.flatMap(({ recipients }) => recipients)).toEqual([
    'a@example.com',
  ]);
});

test('send throws when the login fails', async () => {
  const { send } = await startSmtp((line, { socket }) => {
    if (line.startsWith('AUTH')) {
      socket.write('535 wrong password\r\n');
      return true;
    }
    return false;
  });

  await expect(send('a@example.com')).rejects.toMatchObject({
    code: 'EAUTH',
    responseCode: 535,
  });
});

test('send throws when the server closes each connection at once', async () => {
  const server = createServer((socket) => socket.end());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => void server.close());

  const email = createEmail({
    host: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
  });

  await expect(
    email.send({ to: 'a@example.com', subject: 'Hi', message: 'Hello' }),
  ).rejects.toMatchObject({ code: 'ECONNECTION' });
});
