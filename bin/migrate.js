#!/usr/bin/env node --loader ts-node/esm

import 'dotenv/config';

async function run() {
  const { cli } = await import('../dist/migrate.js');
  cli();
}

run();
