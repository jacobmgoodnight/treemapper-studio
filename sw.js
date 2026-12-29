// Let online visits reach the redirect even when a previous Studio version is cached.
// Retain the last complete local copy for people who open an installed app offline.
self.addEventListener('install', event => event.waitUntil(self.skipWaiting()));
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  const scope = self.registration.scope;
  const url = event.request.url.split('#')[0];
  if (!url.startsWith(scope)) return;
  event.respondWith((async () => {
    try { return await fetch(event.request); }
    catch (error) {
      const key = url === scope ? scope + 'index.html' : url;
      for (const name of await caches.keys()) {
        if (!name.startsWith('treemapper-studio:' + scope + ':')) continue;
        const hit = await (await caches.open(name)).match(key);
        if (hit) return hit;
      }
      throw error;
    }
  })());
});
