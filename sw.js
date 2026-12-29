const version = "0dd475b79b81e2f9", assets = ["index.html","studio.js","studio.css","tree.js","tree.svg","icon-192.png","icon-512.png","app.webmanifest","shared/studio.js","shared/compositor.js","shared/effects.js","shared/util.js","shared/palette.js","shared/layouts.js","shared/font.js","shared/interactive.js","shared/picture.js"];
// The build prepends version and assets. Cache exactly one complete app version.
// Waiting workers activate after the old tabs close, so modules never mix versions.
const prefix = 'treemapper-studio:' + self.registration.scope + ':';
const name = prefix + version;
const urls = new Set(assets.map(file => new URL(file, self.registration.scope).href));
self.addEventListener('install', event => {
  event.waitUntil(caches.open(name).then(cache => cache.addAll([...urls].map(url => new Request(url, { cache: 'reload' })))));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith(prefix) && key !== name).map(key => caches.delete(key)))));
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET') return;
  let url = event.request.url;
  if (url === self.registration.scope) url += 'index.html';
  if (!urls.has(url)) return;
  event.respondWith(caches.open(name).then(cache => cache.match(url)).then(hit => hit || fetch(event.request)));
});
