// Offline copy of what the user has already seen.
// Every read from the database (lists, chats, profiles) is saved on the phone as it arrives.
// When there is no connection, the same read is answered from that copy, so old messages,
// profiles and the inbox still open. Writes are never saved or replayed.
const STORE = 'lumen-data-v1';
const MAX_ENTRIES = 800;
// Database functions that only read. Anything else (mark as read, PIN checks...) needs the internet.
const READ_RPCS = new Set(['get_inbox', 'feed_posts', 'story_tray', 'profile_stats', 'profile_highlights', 'highlight_stories']);
const realFetch = globalThis.fetch.bind(globalThis);
let puts = 0;
let currentUser = null;
export function setOfflineUser(uid) { currentUser = uid || null; }

function userOf(headers) {
  const auth = headers.get('authorization') || '';
  const token = auth.replace(/^Bearer\s+/i, '');
  try {
    const p = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return p.sub || null;   // the public key has no user: nothing is saved for it
  } catch { return null; }
}

function cacheable(url, method) {
  if (!url.pathname.includes('/rest/v1/')) return false;
  if (method === 'GET') return true;
  const rpc = url.pathname.match(/\/rest\/v1\/rpc\/([a-z_]+)$/);
  return method === 'POST' && !!rpc && READ_RPCS.has(rpc[1]);
}

async function keyFor(uid, method, url, body) {
  let tag = '';
  if (body) {
    const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body)));
    tag = '&__b=' + [...d.slice(0, 12)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  return `https://offline.lumen/${uid}/${method}${url.pathname}${url.search}${tag}`;
}

const isNetworkError = (e) => e instanceof TypeError || /fetch|network|load failed/i.test(String(e?.message || e));

export async function offlineFetch(input, init = {}) {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const method = req.method.toUpperCase();
  if (!('caches' in globalThis) || !cacheable(url, method)) return realFetch(input, init);
  // Offline with an expired login, requests go out with the public key only: the saved copy
  // of the signed-in user is still used for reading, but nothing new is saved for it.
  const signed = userOf(req.headers);
  const uid = signed || currentUser;
  if (!uid) return realFetch(input, init);
  const body = method === 'POST' ? (typeof init.body === 'string' ? init.body : await req.clone().text()) : '';
  const key = await keyFor(uid, method, url, body);
  try {
    const res = await realFetch(input, init);
    set(false);
    if (res.ok && signed) {
      const copy = res.clone();
      caches.open(STORE).then(async (c) => {
        const headers = new Headers(copy.headers);
        headers.set('x-lumen-saved', String(Date.now()));
        await c.put(key, new Response(await copy.blob(), { status: copy.status, statusText: copy.statusText, headers }));
        if (++puts % 50 === 0) prune(c);
      }).catch(() => {});
    }
    return res;
  } catch (e) {
    if (!isNetworkError(e)) throw e;
    const hit = await caches.open(STORE).then((c) => c.match(key)).catch(() => null);
    if (hit) { markOffline(); return hit; }
    throw e;
  }
}

async function prune(c) {
  const keys = await c.keys();
  if (keys.length <= MAX_ENTRIES) return;
  await Promise.all(keys.slice(0, keys.length - MAX_ENTRIES).map((k) => c.delete(k)));
}

// Remove one account's saved copy (when it signs out of this phone)
export async function forgetUser(uid) {
  if (!uid || !('caches' in globalThis)) return;
  try {
    const c = await caches.open(STORE);
    const keys = await c.keys();
    await Promise.all(keys.filter((k) => k.url.startsWith(`https://offline.lumen/${uid}/`)).map((k) => c.delete(k)));
  } catch { /* nothing saved */ }
}

// ---------- online / offline state ----------
let offline = typeof navigator !== 'undefined' && navigator.onLine === false;
const listeners = new Set();
function set(v) { if (v === offline) return; offline = v; listeners.forEach((fn) => { try { fn(v); } catch { /* ignore */ } }); }
function markOffline() { set(true); }
export const isOffline = () => offline || navigator.onLine === false;
export function onConnectionChange(fn) { listeners.add(fn); return () => listeners.delete(fn); }
if (typeof window !== 'undefined') {
  window.addEventListener('offline', () => set(true));
  window.addEventListener('online', () => set(false));
}
export { isNetworkError };
