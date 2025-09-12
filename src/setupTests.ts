import 'dotenv/config';

import EventEmitter from 'node:events';

import failOnConsole from 'vitest-fail-on-console';

import { extendMatchers } from './vitest/index.js';

EventEmitter.setMaxListeners(20);

failOnConsole();
extendMatchers(expect);
