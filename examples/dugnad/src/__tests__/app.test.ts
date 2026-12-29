import { readFile } from 'node:fs/promises';

import { type Manifest } from 'vite';

import { createApp } from './utils.js';

// These tests use the production build.
async function manifest() {
  return JSON.parse(
    await readFile('dist/client/.vite/manifest.json', 'utf8'),
  ) as Manifest;
}

test('login links and nested task links load the same app', async () => {
  const { url } = await createApp();
  const entry = (await manifest())['index.html']!;

  for (const path of ['/login/token', '/projects/1/tasks/2']) {
    const response = await fetch(url + path, {
      headers: { Accept: 'text/html' },
    });

    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`src="/${entry.file}"`);
  }
});

test('the signed-in pages load separately from login', async () => {
  const files = await manifest();

  expect(files['index.html']?.dynamicImports).toContain(
    'src/frontend/LoggedIn.tsx',
  );
});
