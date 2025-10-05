import { config } from '@devmoods/config';

import { type RedisClient } from '../redis.js';
import { TokenStorage } from './types.js';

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

  async set(token: string, userId: string, expiresIn: number) {
    await this.redis.set(`${this.keyPrefix}${token}`, userId, {
      EX: expiresIn,
    });
  }

  async get(token: string): Promise<string | null> {
    return this.redis.get(`${this.keyPrefix}${token}`);
  }

  async invalidate(token: string): Promise<void> {
    await this.redis.del(`${this.keyPrefix}${token}`);
  }
}
