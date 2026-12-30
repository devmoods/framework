/**
 * Keeps the app itself on the device, so it opens without coverage.
 * `src/frontend/sync.ts` keeps the trip data in IndexedDB.
 *
 * The two placeholders are filled in by `vite.config.ts`.
 */

const cacheName = `sekk-${'__VERSION__'}`;
const files = ['__FILES__'];

function installRequest(file) {
  // Vite changes the names in /assets/ when the content changes. The page
  // may have just downloaded these files. Reload files with fixed names.
  const cache = file.startsWith('/assets/') ? 'default' : 'reload';
  return new Request(file, { cache });
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(cacheName)
      .then((cache) => cache.addAll(files.map(installRequest)))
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
