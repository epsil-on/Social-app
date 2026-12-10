// App-shell cache: the interface opens offline. Data is saved separately by js/offline.js.
const CACHE = 'lumen-shell-v35';
const SHELL = ['./', './index.html', './manifest.webmanifest', './js/app.js', './js/core.js', './js/feed.js',
  './js/dm.js', './js/profile.js', './js/create.js', './js/notes.js', './js/calls.js', './js/calllog.js', './js/music.js', './js/pins.js', './js/player.js', './js/push.js', './js/accounts.js', './js/closet.js', './js/health.js', './js/config.js', './js/offline.js', './js/vendor/supabase.js', './icons/icon.svg', './icons/icon-192.png'];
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
  // Network first so updates arrive immediately. Without internet, or when the connection is so
  // slow that nothing comes back within 4 seconds, the saved copy is used instead.
  e.respondWith((async () => {
    const net = fetch(e.request, { cache: 'no-cache' }).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(e.request, copy)); }
      return res;
    });
    const saved = await caches.match(e.request, { ignoreSearch: true })
      || (e.request.mode === 'navigate' ? await caches.match('./index.html') : null);
    if (!saved) return net.catch(() => caches.match('./index.html'));
    return Promise.race([net, new Promise(r => setTimeout(() => r(saved), 4000))]).catch(() => saved);
  })());
});

// ---------- phone notifications ----------
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { title: 'Lumen', body: e.data ? e.data.text() : '' }; }
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // The app is open and in front: it already shows this live, so stay quiet (calls ring inside the app too)
    if (wins.some(w => w.focused && w.visibilityState === 'visible')) return;
    await self.registration.showNotification(d.title || 'Lumen', {
      body: d.body || '', tag: d.tag, renotify: !!d.tag, icon: './icons/icon-192.png', badge: './icons/icon-192.png',
      data: { url: d.url || '#/' }, requireInteraction: !!d.call, vibrate: d.call ? [400, 200, 400, 200, 400] : [120],
    });
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const target = new URL('./' + (e.notification.data?.url || '#/'), self.registration.scope).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const w = wins.find(x => x.url.startsWith(self.registration.scope));
    if (w) { await w.focus(); return w.navigate ? w.navigate(target).catch(() => w.postMessage({ go: e.notification.data?.url })) : null; }
    return self.clients.openWindow(target);
  })());
});
