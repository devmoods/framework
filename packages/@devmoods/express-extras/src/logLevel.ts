// An inline type import would make logger.js and this file import each other.
// oxlint-disable-next-line import/consistent-type-specifier-style
import type { Logger } from './logger.js';

// Let middleware check the logger's own level and the current factory
// before it builds the fields. Keep the check out of the public Logger type.
export const logEnabled = new WeakMap<
  Logger,
  (level: 'debug' | 'info') => boolean
>();
