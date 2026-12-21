// Minimal service worker: lets the installed app show notifications and open
// offline to its last-loaded shell. Market data always comes live from Deriv.
const C = 'cbl-v14', FILES = ['./', './index.html', './app.js', './core.js', './research.js', './evolve.js', './manifest.webmanifest', './icon-192.png'];
self.addEventListener('install', e => e.waitUntil(caches.open(C).then(c => c.addAll(FILES)).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (u.origin !== location.origin) return;
  if (e.request.method !== 'GET') return;
  // always ask GitHub for the newest file (cheap check), so old and new files never get mixed
  e.respondWith(fetch(new Request(e.request.url, { cache: 'no-cache', credentials: 'same-origin' })).then(r => { const cp = r.clone(); caches.open(C).then(c => c.put(e.request, cp)); return r; }).catch(() => caches.match(e.request)));
});
self.addEventListener('push', e => { // used by the cloud collector's Web Push (optional)
  let d = {}; try { d = e.data.json(); } catch { d = { title: 'Crash & Boom Lab', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Crash & Boom Lab', { body: d.body || '' }));
});
self.addEventListener('notificationclick', e => { e.notification.close(); e.waitUntil(self.clients.openWindow('./index.html#dash')); });
