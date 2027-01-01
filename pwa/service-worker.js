const CACHE_NAME = 'local-browser-ai-studio-v16';
const APP_SHELL = [
  './bllm.html',
  './pwa/offline.html',
  './pwa/manifest.webmanifest',
  './css/style.css',
  './js/utils.js',
  './js/document-tools.js',
  './js/workspace-tools.js',
  './js/app.js',
  './pwa/register.js',
  './assets/icon.svg',
  './assets/icon-192.png',
  './assets/icon-512.png'
];
const appScope = new URL(self.registration.scope);
const appEntry = new URL('./bllm.html', appScope);
const offlineEntry = new URL('./pwa/offline.html', appScope);
const appShellUrls = new Set(APP_SHELL.map(path => new URL(path, appScope).href));

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys
        .filter(key => key.startsWith('local-browser-ai-studio-') && key !== CACHE_NAME)
        .map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', event => {
  if (event.data === 'SKIP_WAITING') self.skipWaiting();
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;

  if (request.mode === 'navigate') {
    if (url.pathname !== appEntry.pathname) return;
    event.respondWith((async () => {
      try {
        const response = await fetch(request);
        if (response.ok) return response;
        console.info(`App navigation returned HTTP ${response.status}; checking the offline shell.`);
      } catch (error) {
        console.info('App navigation is unavailable; checking the offline shell.', error);
      }
      const cachedApp = await caches.match(appEntry.href);
      if (cachedApp) return cachedApp;
      const offlinePage = await caches.match(offlineEntry.href);
      if (offlinePage) return offlinePage;
      return new Response('The offline app shell is not cached on this device. Reconnect and reload the app.', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' }
      });
    })());
    return;
  }

  if (url.search || !appShellUrls.has(url.href)) return;
  event.respondWith(caches.match(url.href).then(cached => cached || fetch(request)));
});
