import {
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import * as path from 'node:path';

import { overrideConfig } from '@devmoods/config';

import { createEmail } from '../email.js';

let root: string;
let dir: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'email-dir-'));
  dir = path.join(root, 'not', 'made', 'yet');
});

afterEach(async () => {
  await rm(root, { recursive: true });
});

async function readEmails() {
  const names = (await readdir(dir)).sort();
  return Promise.all(
    names.map((name) => readFile(path.join(dir, name), 'utf8')),
  );
}

test('EMAIL_DIR saves emails as text files, with long links in one piece', async () => {
  onTestFinished(overrideConfig({ EMAIL_DIR: dir }));

  const url = `https://example.com/login?token=${'a1='.repeat(100)}&next=/`;
  const onEmailSent = vi.fn();
  const email = createEmail({ onEmailSent });

  await email.send({
    to: ['Ola <ola@example.com>', 'kari@example.com'],
    subject: 'Påmelding',
    message: `Hei på deg!\n\n${url}`,
  });

  expect(await readEmails()).toEqual([
    [
      'From: ci@example.com',
      'To: ola@example.com, kari@example.com',
      'Subject: Påmelding',
      '',
      'Hei på deg!',
      '',
      url,
      '',
    ].join('\n'),
  ]);
  expect(onEmailSent).toHaveBeenCalledTimes(1);
});

test('only the user that runs the app can read the files', async () => {
  const email = createEmail({ dir });

  await email.send({ to: 'ola@example.com', subject: 'Hi', message: 'Hello' });

  const [name] = await readdir(dir);

  expect((await stat(dir)).mode & 0o777).toEqual(0o700);
  expect((await stat(path.join(dir, name!))).mode & 0o777).toEqual(0o600);
});

test('each email gets its own file, also when sent at once', async () => {
  const email = createEmail({ dir });

  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      email.send({ to: 'ola@example.com', subject: `${i}`, message: 'Hello' }),
    ),
  );

  expect(await readdir(dir)).toHaveLength(20);
});

test('emails sent with the transporter are saved too', async () => {
  const { transporter } = createEmail({ dir });

  const info = await transporter.sendMail({
    from: 'ci@example.com',
    to: 'ola@example.com',
    subject: 'Hi',
    text: 'Hello',
  });

  const [name] = await readdir(dir);

  expect(info).toMatchObject({
    accepted: ['ola@example.com'],
    rejected: [],
    response: `Saved in ${path.join(dir, name!)}`,
  });
});

test('the subject is one line, and can be left out', async () => {
  const email = createEmail({ dir });

  await email.send({
    to: 'ola@example.com',
    subject: 'Hi\r\nTo: kari@example.com',
    message: '',
  });
  await email.send({ to: 'ola@example.com', message: 'Hello' });

  expect((await readEmails()).toSorted()).toEqual([
    'From: ci@example.com\nTo: ola@example.com\nSubject: \n\nHello\n',
    'From: ci@example.com\nTo: ola@example.com\nSubject: Hi To: kari@example.com\n\n\n',
  ]);
});

test('send throws when there are no recipients, like with SMTP', async () => {
  const email = createEmail({ dir });

  await expect(email.send({ subject: 'Hi', message: 'Hello' })).rejects.toThrow(
    'Email: no recipients',
  );

  await expect(readdir(dir)).rejects.toThrow('ENOENT');
});

test('send throws when the file can not be saved', async () => {
  const file = path.join(root, 'file');
  await writeFile(file, '');
  const onEmailSent = vi.fn();
  const email = createEmail({ dir: file, onEmailSent });

  await expect(
    email.send({ to: 'ola@example.com', subject: 'Hi', message: 'Hello' }),
  ).rejects.toThrow('EEXIST');

  expect(onEmailSent).not.toHaveBeenCalled();
});

test('in production, dir is not used and the email goes to SMTP', async () => {
  vi.stubEnv('NODE_ENV', 'production');
  onTestFinished(() => void vi.unstubAllEnvs());

  let connections = 0;
  const smtp = createServer((socket) => {
    connections += 1;
    socket.end('421 closed\r\n');
  });
  await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve));
  onTestFinished(() => void smtp.close());

  const { port } = smtp.address() as AddressInfo;
  const email = createEmail({ dir, host: '127.0.0.1', port });

  await expect(
    email.send({ to: 'ola@example.com', subject: 'Hi', message: 'Hello' }),
  ).rejects.toThrow('421');

  expect(connections).toEqual(1);
  await expect(readdir(dir)).rejects.toThrow('ENOENT');
});
