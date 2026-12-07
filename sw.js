// App-shell cache: the interface opens offline; data always comes live from Supabase.
const CACHE = 'lumen-shell-v21';
const SHELL = ['./', './index.html', './manifest.webmanifest', './js/app.js', './js/core.js', './js/feed.js',
  './js/dm.js', './js/profile.js', './js/create.js', './js/notes.js', './js/calls.js', './js/calllog.js', './js/music.js', './js/pins.js', './js/player.js', './js/accounts.js', './js/closet.js', './js/config.js', './icons/icon.svg', './icons/icon-192.png'];
self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return; // never cache API or media
  // Network first so updates arrive immediately; cache as offline fallback
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then(res => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
    return res;
  }).catch(() => caches.match(e.request).then(r => r || caches.match('./index.html'))));
});
