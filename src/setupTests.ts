import 'dotenv/config';

import EventEmitter from 'node:events';

import { extendMatchers, failOnConsole } from './vitest/index.js';

EventEmitter.setMaxListeners(20);

failOnConsole();
extendMatchers(expect);
