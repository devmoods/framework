require('dotenv/config');

async function run() {
  const { cli } = await import('../dist/migrate.js');
  cli();
}

run();
