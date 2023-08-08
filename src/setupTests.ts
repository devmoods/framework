import 'dotenv/config';

import * as crypto from 'node:crypto';

// @ts-ignore
import createFetchMock from 'vitest-fetch-mock';
import { vi } from 'vitest';

const fetchMocker = createFetchMock(vi);
fetchMocker.enableMocks();

// @ts-ignore
globalThis.crypto = crypto;
