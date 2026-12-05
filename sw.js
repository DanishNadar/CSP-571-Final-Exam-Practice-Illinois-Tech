const cacheName = 'csp571-lab-v2';
const shell = ['/', '/index.html', '/styles.css', '/app.js', '/data.js', '/icon.svg', '/manifest.webmanifest'];

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll(shell)));
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== cacheName).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});

// network first so new deploys show up immediately, cache as the offline fallback
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const sameOrigin = new URL(request.url).origin === location.origin;
  const isFont = /fonts\.(googleapis|gstatic)\.com/.test(request.url);
  if (!sameOrigin && !isFont) return;
  event.respondWith(
    fetch(request)
      .then(response => {
        if (response.ok || response.type === 'opaque') caches.open(cacheName).then(cache => cache.put(request, response.clone()));
        return response;
      })
      .catch(() => caches.match(request).then(hit => hit || (request.mode === 'navigate' ? caches.match('/index.html') : Response.error())))
  );
});