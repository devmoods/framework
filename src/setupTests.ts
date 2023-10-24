import 'dotenv/config';

import * as crypto from 'node:crypto';

try {
  // @ts-ignore
  globalThis.crypto = crypto;
} catch (e) {
  // empty
}
