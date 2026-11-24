/**
 * Keeps the app itself on the device, so it opens without coverage. The data
 * is not its business: that is in localStorage, see `src/frontend/sync.ts`.
 *
 * The two placeholders are filled in by `vite.config.ts`.
 */

const cacheName = `sekk-${'__VERSION__'}`;
const files = ['__FILES__'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      // `reload` goes past the HTTP cache, which may have old files
      .then((cache) =>
        cache.addAll(
          files.map((file) => new Request(file, { cache: 'reload' })),
        ),
      )
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((name) => name.startsWith('sekk-') && name !== cacheName)
            .map((name) => caches.delete(name)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  const isPage =
    request.mode === 'navigate' &&
    !url.pathname.startsWith('/api/') &&
    !url.pathname.startsWith('/health');

  // All pages are the same file. The one on the device is there right away. A
  // new version is installed in the background, for the next visit.
  const file = isPage ? '/index.html' : url.pathname;

  if (files.includes(file)) {
    event.respondWith(
      caches
        .open(cacheName)
        .then((cache) => cache.match(file))
        .then((cached) => cached ?? fetch(request)),
    );
  }
});
