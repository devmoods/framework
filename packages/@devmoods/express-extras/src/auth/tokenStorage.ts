import { config } from '@devmoods/config';

import { TokenStorage } from './types.js';

import { type RedisClient } from '../redis.js';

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

  async get(token: string): Promise<string | null> {
    return this.redis.get(`${this.keyPrefix}${token}`);
  }

  async invalidate(token: string): Promise<void> {
    await this.redis.del(`${this.keyPrefix}${token}`);
  }
}

export class MemoryTokenStorage extends TokenStorage {
  #tokens: Map<string, [string, number]> = new Map();

  async set(token: string, userId: string, expiresInSeconds: number) {
    this.#tokens.set(token, [userId, Date.now() + expiresInSeconds * 1000]);
  }

  async get(token: string): Promise<string | null> {
    const entry = this.#tokens.get(token);
    if (entry == null) {
      return null;
    }
    const [value, expires] = entry;
    if (expires != null && Date.now() >= expires) {
      this.#tokens.delete(token);
      return null;
    }

    return value;
  }

  async invalidate(token: string): Promise<void> {
    this.#tokens.delete(token);
  }
}
