import dotenv from 'dotenv';
dotenv.config();

import EventEmitter from 'node:events';

import { loadConfig } from '@devmoods/config';

import { config } from './config.js';
import { extendMatchers, failOnConsole } from './vitest/index.js';

EventEmitter.setMaxListeners(20);

failOnConsole();
extendMatchers(expect);

loadConfig(config);
