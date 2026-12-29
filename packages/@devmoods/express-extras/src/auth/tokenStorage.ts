import { config } from '@devmoods/config';

import { TokenStorage } from './types.js';

import { defineLuaScript, runLuaScript, type RedisClient } from '../redis.js';

const COMPARE_AND_SWAP_SCRIPT = defineLuaScript(`
if redis.call('GET', KEYS[1]) ~= ARGV[1] then
  return 0
end
if #ARGV == 1 then
  redis.call('DEL', KEYS[1])
else
  redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
end
return 1
`);

export class RedisTokenStorage extends TokenStorage {
  redis: RedisClient;
  keyPrefix: string;

  constructor(
    redis: RedisClient,
    keyPrefix = `${config.REDIS_KEY_PREFIX}auth:`,
  ) {
    super();
    this.redis = redis;
    this.keyPrefix = keyPrefix;
  }

  async set(token: string, userId: string, expiresInSeconds: number) {
    await this.redis.set(`${this.keyPrefix}${token}`, userId, {
      expiration: { type: 'EX', value: expiresInSeconds },
    });
  }

  async add(token: string, value: string, expiresInSeconds: number) {
    const result = await this.redis.set(`${this.keyPrefix}${token}`, value, {
      condition: 'NX',
      expiration: { type: 'EX', value: expiresInSeconds },
    });
    return result !== null;
  }

  async get(token: string): Promise<string | null> {
    return this.redis.get(`${this.keyPrefix}${token}`);
  }

  async invalidate(token: string): Promise<void> {
    await this.redis.del(`${this.keyPrefix}${token}`);
  }

  async compareAndSwap(
    token: string,
    expected: string,
    value: string | null,
  ): Promise<boolean> {
    const result = await runLuaScript(this.redis, COMPARE_AND_SWAP_SCRIPT, {
      keys: [`${this.keyPrefix}${token}`],
      arguments: value === null ? [expected] : [expected, value],
    });
    return result === 1;
  }

  async touch(token: string, expiresInSeconds: number): Promise<boolean> {
    const result = await this.redis.expire(
      `${this.keyPrefix}${token}`,
      expiresInSeconds,
    );
    return result === 1;
  }
}

export class MemoryTokenStorage extends TokenStorage {
  #tokens: Map<string, [string, number]> = new Map();
  #sweep = this.#tokens.entries();

  #store(token: string, value: string, expiresInSeconds: number) {
    const now = Date.now();
    this.#tokens.set(token, [value, now + expiresInSeconds * 1000]);
    this.#removeExpired(now);
  }

  #remove(token: string) {
    // A paused iterator can keep the old backing store when the map shrinks.
    if (this.#tokens.delete(token)) {
      this.#removeExpired(Date.now());
    }
  }

  #removeExpired(now: number) {
    // Unanswered challenges may never be read. The iterator sees new keys
    // too, so visit two per write to catch up even if every key is new.
    for (let i = 0; i < 2; i++) {
      const next = this.#sweep.next();
      if (next.done) {
        this.#sweep = this.#tokens.entries();
        break;
      }
      const [key, [, expires]] = next.value;
      if (now >= expires) {
        this.#tokens.delete(key);
      }
    }
  }

  async set(token: string, userId: string, expiresInSeconds: number) {
    this.#store(token, userId, expiresInSeconds);
  }

  async add(token: string, value: string, expiresInSeconds: number) {
    // No awaits between the read and the write, so this is atomic.
    const entry = this.#tokens.get(token);
    if (entry != null && Date.now() < entry[1]) {
      return false;
    }
    this.#store(token, value, expiresInSeconds);
    return true;
  }

  async get(token: string): Promise<string | null> {
    const entry = this.#tokens.get(token);
    if (entry == null) {
      return null;
    }
    const [value, expires] = entry;
    if (expires != null && Date.now() >= expires) {
      this.#remove(token);
      return null;
    }

    return value;
  }

  async invalidate(token: string): Promise<void> {
    this.#remove(token);
  }

  async compareAndSwap(
    token: string,
    expected: string,
    value: string | null,
  ): Promise<boolean> {
    // No awaits between the read and the write, so this is atomic.
    const entry = this.#tokens.get(token);
    if (entry == null || Date.now() >= entry[1]) {
      this.#remove(token);
      return false;
    }
    if (entry[0] !== expected) {
      return false;
    }
    if (value === null) {
      this.#remove(token);
    } else {
      this.#tokens.set(token, [value, entry[1]]);
    }
    return true;
  }

  async touch(token: string, expiresInSeconds: number): Promise<boolean> {
    const entry = this.#tokens.get(token);
    if (entry == null || Date.now() >= entry[1]) {
      this.#remove(token);
      return false;
    }
    this.#tokens.set(token, [entry[0], Date.now() + expiresInSeconds * 1000]);
    return true;
  }
}
