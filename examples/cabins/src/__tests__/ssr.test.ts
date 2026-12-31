import { randomUUID } from 'node:crypto';

import { createApp, createCabin, createTestUser, inDays } from './utils.js';

// These need `pnpm run build`, since the tests run the built pages. A page
// makes several requests at a time, and they can not share a transaction, so
// there is no isolation. Use names and regions that are unique.

test('the cabin page is complete without JavaScript', async () => {
  const visitor = await (await createApp()).visit();
  const { slug } = await createCabin({
    name: 'Fjelltopp',
    summary: 'On the top of <b>everything</b>',
  });

  const { response, html } = await visitor.page(`/cabins/${slug}`);

  expect(response.status).toBe(200);
  expect(html).toContain('>Fjelltopp, Testheimen | Varde</title>');
  expect(html).toMatch(/<meta[^>]+name="description"[^>]+On the top of/);
  expect(html).toContain('Wood stove');
  expect(html).toContain('It only exists in tests.');
  expect(html).not.toContain('<b>everything</b>');
});

test('the page gets its CSS and fonts from the app only', async () => {
  const visitor = await (await createApp()).visit();
  const { html } = await visitor.page('/');
  const stylesheets = html
    .match(/<link[^>]+rel="stylesheet"[^>]*>/g)!
    .map((link) => /href="([^"]+)"/.exec(link)![1]!);

  // A stylesheet on another host holds back the first paint
  expect(stylesheets).toEqual([
    expect.stringMatching(/^\/assets\/[^/]+\.css$/),
  ]);

  const { html: css } = await visitor.page(stylesheets[0]!);
  const fontFaces = css.match(/@font-face\s*\{[^}]+\}/g)!;

  for (const family of ['Figtree Variable', 'Young Serif']) {
    // The one with the letters A to Z
    const latin = fontFaces.find(
      (face) => face.includes(family) && face.includes('U+20-7E'),
    )!;
    const file = /url\(["']?(\/assets\/[^"')]+)/.exec(latin)![1]!;
    const { response } = await visitor.page(file);

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('font/woff2');
    expect(response.headers.get('cache-control')).toContain('immutable');
  }
});

test('every inline script has the nonce of the page', async () => {
  const visitor = await (await createApp()).visit();

  for (const path of ['/', '/auth/login', '/auth/signup']) {
    const { response, html } = await visitor.page(path);
    const nonce = /'nonce-([^']+)'/.exec(
      response.headers.get('content-security-policy')!,
    )![1]!;
    const inline = html.match(/<script(?![^>]*\bsrc=)[^>]*>/g)!;

    expect(inline.length).toBeGreaterThan(0);

    for (const script of inline) {
      expect(script).toContain(`nonce="${nonce}"`);
    }
  }
});

test('the search page shows what the URL asks for', async () => {
  const visitor = await (await createApp()).visit();
  const region = `region-${randomUUID()}`;
  await createCabin({ name: 'Innafor', region });
  await createCabin({ name: 'Utafor', region: 'Lyngen' });

  // A form sends the empty fields too
  const { html } = await visitor.page(
    `/cabins?region=${region}&checkIn=&checkOut=&guests=`,
  );

  expect(html).toContain('Innafor');
  expect(html).not.toContain('Utafor');
  expect(html).toContain(`Cabins in ${region}`);
});

test('the cabin cards do not skip a heading level', async () => {
  const visitor = await (await createApp()).visit();
  const region = `region-${randomUUID()}`;
  await createCabin({ name: 'Overskrift', region });

  // Right under the h1
  const search = await visitor.page(`/cabins?region=${region}`);

  expect(search.html).toMatch(/<h2[^>]*><a[^>]*>Overskrift<\/a><\/h2>/);

  // Under "What guests like best"
  const home = await visitor.page('/');

  expect(home.html).toMatch(/<h3[^>]*><a[^>]*>[^<]+<\/a><\/h3>/);
  expect(home.html).not.toMatch(/<h2[^>]*><a[^>]*>[^<]+<\/a><\/h2>/);
});

test('unknown pages and cabins are 404', async () => {
  const visitor = await (await createApp()).visit();

  for (const path of ['/unknown', '/cabins/unknown']) {
    const { response, html } = await visitor.page(path);

    expect(response.status).toBe(404);
    expect(html).toContain('You have lost the trail');
  }
});

test('private pages are rendered for the user in the cookie', async () => {
  const app = await createApp();
  const visitor = await app.visit();
  const { response } = await visitor.page('/bookings');

  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe('/auth/login?next=%2Fbookings');

  const guest = await app.visit(await createTestUser('Kari Nordmann'));
  const { slug } = await createCabin({ name: 'Min hytte' });
  await guest.post('/api/v1/bookings', {
    slug,
    checkIn: inDays(3),
    checkOut: inDays(5),
    guests: 1,
  });

  const { html } = await guest.page('/bookings');

  expect(html).toContain('Min hytte');
  expect(html).toContain('"name":"Kari Nordmann"');
  expect(html).not.toContain('password');
});

test('search engines get a sitemap', async () => {
  const visitor = await (await createApp()).visit();
  const { slug } = await createCabin();
  const hidden = await createCabin({ is_published: false });

  const { html: sitemap } = await visitor.page('/sitemap.xml');

  expect(sitemap).toContain(`/cabins/${slug}</loc>`);
  expect(sitemap).not.toContain(hidden.slug);

  const { html: robots } = await visitor.page('/robots.txt');

  expect(robots).toContain('/sitemap.xml');
});

test('the login page keeps next for Google, and says when that login failed', async () => {
  const visitor = await (await createApp()).visit();
  const { html } = await visitor.page(
    '/auth/login?error=google_login&next=%2Fbookings',
  );

  expect(html).toContain('/api/v1/auth/google/login?next=%2Fbookings');
  expect(html).toContain('You were not logged in with Google');

  const other = await visitor.page('/auth/login?next=%2F%09%2Fevil.example');

  expect(other.html).toContain('href="/api/v1/auth/google/login"');
  expect(other.html).not.toContain('You were not logged in with Google');
});

test('the admin sends a visitor to the login page, and back after it', async () => {
  const visitor = await (await createApp()).visit();
  const { response } = await visitor.page('/superadmin/users');

  expect(response.status).toBe(302);
  expect(response.headers.get('location')).toBe(
    '/auth/login?next=%2Fsuperadmin%2Fusers',
  );
});
