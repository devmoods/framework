import { randomUUID } from 'node:crypto';
import net from 'node:net';

import { TimeoutError } from '@devmoods/fetch';
import { TimeoutError as RedisTimeoutError, TimeoutReadError } from 'redis';

import {
  closeRedis,
  connectRedis,
  createRedis,
  defineLuaScript,
  runLuaScript,
} from '../redis.js';

test('redis', async () => {
  const redis = createRedis();

  await redis.connect();
  await redis.ping();
  await redis.close();
});

test('connectRedis() connects', async () => {
  const redis = createRedis();

  await connectRedis(redis);
  await redis.ping();
  await redis.close();
});

test('connectRedis() gives up and closes the client when Redis is down', async () => {
  const redis = createRedis({ url: 'redis://127.0.0.1:1' });

  const error = await connectRedis(redis, { timeoutMs: 50 }).then(
    () => undefined,
    (reason: unknown) => reason,
  );

  expect(error).toBeInstanceOf(TimeoutError);
  expect(error).toHaveProperty('message', 'Redis did not connect in 50 ms');
  // The URL can hold a password.
  expect(String(error)).not.toContain('127.0.0.1');
  expect(redis.isOpen).toBe(false);
});

test('connectRedis() rejects when connect fails', async () => {
  const redis = createRedis();
  await redis.connect();

  await expect(connectRedis(redis)).rejects.toThrow('Socket already opened');

  await redis.close();
});

test('redis onError()', () => {
  const onError = vi.fn();
  const redis = createRedis({ onError });

  const error = new Error('Hello World');
  redis.emit('error', error);

  expect(onError).toHaveBeenCalledWith(error);
});

test('connectRedis() rejects with TimeoutError even if destroy() throws', async () => {
  const client = {
    connect: () => new Promise<void>(() => {}),
    destroy: () => {
      throw new Error('destroy failed');
    },
  };

  const connecting = connectRedis(client as any, { timeoutMs: 20 });

  await expect(connecting).rejects.toBeInstanceOf(TimeoutError);
  await expect(connecting).rejects.toThrow('Redis did not connect in 20 ms');
});

/**
 * Answers `GET key` with `value of key`, and `+OK` to other commands. While
 * `stall` is set it holds the replies, and `resume()` sends them late.
 */
async function createFakeRedis() {
  const state = { stall: false };
  const held: { socket: net.Socket; reply: string }[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('data', (data) => {
      const lines = data.toString().split('\r\n');

      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('*')) {
          continue;
        }
        const args = Array.from(
          { length: Number(lines[i].slice(1)) },
          (_, n) => lines[i + 2 + n * 2],
        );
        const value = `value of ${args[1]}`;
        const reply =
          args[0].toUpperCase() === 'GET'
            ? `$${value.length}\r\n${value}\r\n`
            : '+OK\r\n';
        if (state.stall) {
          held.push({ socket, reply });
        } else {
          socket.write(reply);
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return {
    state,
    url: `redis://127.0.0.1:${port}`,
    resume() {
      state.stall = false;
      for (const { socket, reply } of held) {
        socket.write(reply);
      }
      held.length = 0;
    },
    close() {
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
    },
  };
}

test('createRedis() rejects a command Redis does not answer after commandTimeoutMs', async () => {
  const fake = await createFakeRedis();
  const redis = createRedis({ url: fake.url, commandTimeoutMs: 50 });
  await redis.connect();

  expect(await redis.get('key')).toBe('value of key');

  const duplicate = redis.duplicate();
  await duplicate.connect();

  // The job worker catches these classes, see `finish()` in redis-jobs.ts.
  fake.state.stall = true;

  await expect(redis.get('key')).rejects.toBeInstanceOf(TimeoutReadError);
  await expect(
    redis.eval('return 1', { keys: [], arguments: [] }),
  ).rejects.toBeInstanceOf(TimeoutReadError);
  await expect(duplicate.get('key')).rejects.toThrow('timed out after 50ms');

  redis.destroy();
  duplicate.destroy();
  fake.close();
});

test('createRedis() rejects a command that waits to be sent after commandTimeoutMs', async () => {
  const fake = await createFakeRedis();
  const redis = createRedis({ url: fake.url, commandTimeoutMs: 50 });
  redis.on('error', () => {});
  await redis.connect();

  // Redis goes away, so the client queues commands while it reconnects.
  fake.close();
  await vi.waitFor(() => expect(redis.isReady).toBe(false));

  await expect(redis.get('key')).rejects.toBeInstanceOf(RedisTimeoutError);

  redis.destroy();
});

test('createRedis() gives the late reply of a timed-out command to nobody', async () => {
  const fake = await createFakeRedis();
  const redis = createRedis({ url: fake.url, commandTimeoutMs: 50 });
  await redis.connect();

  fake.state.stall = true;

  await expect(redis.get('first')).rejects.toThrow('timed out after 50ms');

  fake.resume();

  expect(await redis.get('second')).toBe('value of second');
  expect(await redis.get('third')).toBe('value of third');

  await redis.close();
  fake.close();
});

test('createRedis() waits without commandTimeoutMs', async () => {
  const fake = await createFakeRedis();
  const redis = createRedis({ url: fake.url });
  await redis.connect();

  fake.state.stall = true;
  const result = await Promise.race([
    redis.get('key').catch(() => 'rejected'),
    new Promise((resolve) => setTimeout(() => resolve('waiting'), 100)),
  ]);

  expect(result).toBe('waiting');

  redis.destroy();
  fake.close();
});

test('createRedis() works against Redis with commandTimeoutMs', async () => {
  const redis = createRedis({ commandTimeoutMs: 1000 });
  await redis.connect();

  expect(await redis.ping()).toBe('PONG');

  await redis.close();
});

test.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
  'createRedis() rejects commandTimeoutMs %s',
  (commandTimeoutMs) => {
    expect(() => createRedis({ commandTimeoutMs })).toThrow(
      'commandTimeoutMs must be a positive finite number',
    );
  },
);

test('closeRedis() closes an open client', async () => {
  const redis = createRedis();
  await redis.connect();

  expect(await closeRedis(redis)).toBe(true);
  expect(redis.isOpen).toBe(false);
  // Twice is fine, and so is a client that never connected.
  expect(await closeRedis(redis)).toBe(true);
  expect(await closeRedis(createRedis())).toBe(true);
});

test('closeRedis() destroys a client when Redis does not answer', async () => {
  const fake = await createFakeRedis();
  const redis = createRedis({ url: fake.url });
  await redis.connect();

  fake.state.stall = true;
  const pending = redis.get('key');
  const rejected = expect(pending).rejects.toThrow();

  expect(await closeRedis(redis, { timeoutMs: 20 })).toBe(false);
  expect(redis.isOpen).toBe(false);

  await rejected;

  fake.close();
});

test('runLuaScript() sends the source once, then only the SHA1', async () => {
  const redis = createRedis();
  await redis.connect();
  // New source, so Redis does not have it yet.
  const value = randomUUID();
  const script = defineLuaScript(`return {KEYS[1], ARGV[1], '${value}'}`);
  const evalSpy = vi.spyOn(redis, 'eval');
  const evalShaSpy = vi.spyOn(redis, 'evalSha');

  const options = { keys: ['key'], arguments: ['argument'] };

  expect(await runLuaScript(redis, script, options)).toEqual([
    'key',
    'argument',
    value,
  ]);
  expect(await runLuaScript(redis, script, options)).toEqual([
    'key',
    'argument',
    value,
  ]);

  expect(evalSpy).toHaveBeenCalledOnce();
  expect(evalShaSpy).toHaveBeenCalledTimes(2);
  expect(evalShaSpy).toHaveBeenCalledWith(script.sha1, options);

  await redis.close();
});

test('runLuaScript() passes on other errors', async () => {
  const redis = createRedis();
  await redis.connect();
  const script = defineLuaScript(
    `-- ${randomUUID()}\nreturn redis.call('NO_SUCH_COMMAND')`,
  );
  const evalSpy = vi.spyOn(redis, 'eval');

  await expect(runLuaScript(redis, script, {})).rejects.toThrow();
  // Now Redis has the script, and the error comes from EVALSHA.
  await expect(runLuaScript(redis, script, {})).rejects.toThrow(
    /Unknown Redis command/,
  );
  expect(evalSpy).toHaveBeenCalledTimes(1);

  vi.spyOn(redis, 'evalSha').mockRejectedValueOnce(new Error('lost'));

  await expect(runLuaScript(redis, script, {})).rejects.toThrow('lost');
  expect(evalSpy).toHaveBeenCalledTimes(1);

  await redis.close();
});

test('closeRedis() stops its timer when close() rejects', async () => {
  const redis = createRedis();
  await redis.connect();
  const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
  vi.spyOn(redis, 'close').mockRejectedValueOnce(new Error('already closed'));

  await expect(closeRedis(redis)).rejects.toThrow('already closed');
  expect(clearTimeoutSpy).toHaveBeenCalled();

  await redis.close();
});

test.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
  'closeRedis() rejects timeoutMs %s',
  async (timeoutMs) => {
    await expect(closeRedis(createRedis(), { timeoutMs })).rejects.toThrow(
      'timeoutMs must be a non-negative finite number',
    );
  },
);
