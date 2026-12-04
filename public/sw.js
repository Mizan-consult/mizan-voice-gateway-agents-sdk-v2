/* Mizan service worker: install support only. Never caches the voice page. */
const OFFLINE = '/offline.html';
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open('mizan-v1').then((c) => c.addAll([OFFLINE, '/icons/icon-192.png'])).catch(() => {}));
  self.skipWaiting();
});
self.addEventListener('activate', (e) => { e.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || req.mode !== 'navigate') return;
  e.respondWith(fetch(req).catch(async () => {
    const offline = await caches.match(OFFLINE).catch(() => undefined);
    return offline ?? new Response('Voice calls require an internet connection.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }));
});
