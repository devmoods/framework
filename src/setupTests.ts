import 'dotenv/config';

import EventEmitter from 'node:events';

import failOnConsole from 'vitest-fail-on-console';

EventEmitter.setMaxListeners(20);

failOnConsole();
