import 'dotenv/config';

import * as crypto from 'node:crypto';

try {
  // @ts-expect-error crypto
  globalThis.crypto = crypto;
} catch (e) {
  // empty
}
