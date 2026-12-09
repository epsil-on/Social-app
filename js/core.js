// Core: Supabase client, shared state, DOM helpers, media, dialogs.
import { createClient } from './vendor/supabase.js';
import { offlineFetch, isOffline, isNetworkError } from './offline.js';
import { SUPABASE_URL, SUPABASE_KEY, APP_NAME } from './config.js';

export { APP_NAME };

// Storage that survives environments where localStorage is blocked
const memStore = new Map();
const safeStorage = {
  getItem(k) { try { return localStorage.getItem(k); } catch { return memStore.get(k) ?? null; } },
  setItem(k, v) { try { localStorage.setItem(k, v); } catch { memStore.set(k, v); } },
  removeItem(k) { try { localStorage.removeItem(k); } catch { memStore.delete(k); } },
};

export const sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { storage: safeStorage, persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  global: { fetch: offlineFetch },   // keeps a copy of what was read, for use without internet
});

export const state = {
  me: null,            // my profile row
  lockUnlocked: false, // locked chats revealed for this session
  unreadDM: 0,
  unreadNotif: 0,
};

// ---------- DOM ----------
export function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k === 'html') el.innerHTML = v; // only used with trusted icon markup
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : String(kid));
  }
  return el;
}

const P = {
  home: '<path d="M2.5 11.2 12 3.6l9.5 7.6"/><path d="M5 10.8V20h5v-4.3a2 2 0 0 1 4 0V20h5v-9.2"/>',
  reels: '<rect x="3" y="3" width="18" height="18" rx="4"/><path d="M3 8h18M8 3l3 5M14 3l3 5"/><path d="m10 12 5 3-5 3z"/>',
  plus: '<rect x="3" y="3" width="18" height="18" rx="5"/><path d="M12 8v8M8 12h8"/>',
  send: '<path d="M22 3 11 14"/><path d="M22 3 15 21l-4-7-7-4z"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 4-6 8-6s8 2 8 6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>',
  heart: '<path d="M12 21s-7.5-4.6-9.5-9.3C1 8 3.5 4.5 7 4.5c2 0 3.6 1.1 5 3 1.4-1.9 3-3 5-3 3.5 0 6 3.5 4.5 7.2C19.5 16.4 12 21 12 21z"/>',
  comment: '<path d="M21 12a8.5 8.5 0 0 1-12.6 7.4L3 21l1.6-5.2A8.5 8.5 0 1 1 21 12z"/>',
  bell: '<path d="M6 16V11a6 6 0 1 1 12 0v5l2 2H4z"/><path d="M10 20a2 2 0 0 0 4 0"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
  back: '<path d="M15 18 9 12l6-6"/>',
  more: '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
  lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  unlock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-2"/>',
  image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/>',
  mic: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  x: '<path d="M18 6 6 18M6 6l12 12"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  users: '<circle cx="9" cy="8" r="4"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6"/><path d="M16 4a4 4 0 0 1 0 8M22 21c0-3-1.5-5-4-5.7"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
  calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  trash: '<path d="M3 6h18M8 6V4h8v2M6 6l1 15h10l1-15"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  grid: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>',
  volume: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>',
  mute: '<path d="M11 5 6 9H2v6h4l5 4z"/><path d="m22 9-6 6M16 9l6 6"/>',
  play: '<path d="m7 4 13 8-13 8z"/>',
  pause: '<path d="M7 4h4v16H7zM14 4h4v16h-4z"/>',
  music: '<g fill="currentColor" stroke="none"><path d="M8.6 5.6 20.4 2.4v4.2L8.6 9.8z"/><rect x="8.6" y="6" width="1.7" height="11.4"/><rect x="18.7" y="2.8" width="1.7" height="11.6"/><ellipse cx="7" cy="17.6" rx="3" ry="2.3" transform="rotate(-20 7 17.6)"/><ellipse cx="17.1" cy="14.6" rx="3" ry="2.3" transform="rotate(-20 17.1 14.6)"/></g>',
  note: '<path d="M4 5h16v11H9l-5 4z"/>',
  add: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  shirtHanger: '<path d="M10.2 4.1a1.8 1.8 0 1 1 2.6 1.6c-.5.3-.8.7-.8 1.2v.6"/><path fill="currentColor" stroke="none" d="M8.7 7.2 3.6 9.4l1.7 3.9 2.2-.9V21.2h9V12.4l2.2.9 1.7-3.9-5.1-2.2c-.4 1.3-1.7 2.1-3.3 2.1s-2.9-.8-3.3-2.1z"/>',
  dotsV: '<circle cx="12" cy="5" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="19" r="1.4" fill="currentColor"/>',
  refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/>',
  hanger: '<path d="M9.6 5.6a2.4 2.4 0 1 1 3.4 2.2c-.6.3-1 .8-1 1.5V10"/><path d="M12 10 2.9 16.6a1 1 0 0 0 .6 1.9h17a1 1 0 0 0 .6-1.9z"/>',
  phone: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z"/>',
  phoneOff: '<path d="M10.7 13.3a16 16 0 0 1-2.7-3.5L9.3 8.5a2 2 0 0 0 .5-2.1c-.3-.9-.6-1.8-.7-2.7A2 2 0 0 0 7.1 2h-3a2 2 0 0 0-2 2.2 19.8 19.8 0 0 0 3.1 8.6"/><path d="M14.6 15.5a16 16 0 0 0 1.6.9l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1"/><path d="M22 2 2 22"/>',
  video: '<rect x="2" y="6" width="14" height="12" rx="2"/><path d="m16 10 6-3.5v11L16 14"/>',
  videoOff: '<path d="M16 16v1a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h2m5 0h3a2 2 0 0 1 2 2v3.3l1 1L22 7v10"/><path d="M2 2l20 20"/>',
  micOff: '<path d="M9 9v3a3 3 0 0 0 5.1 2.1M15 9.3V5a3 3 0 0 0-5.9-.6"/><path d="M19 10v2a7 7 0 0 1-.7 3M5 10v2a7 7 0 0 0 11.7 5.2M12 19v3"/><path d="M2 2l20 20"/>',
  playRound: '<path d="M8.5 6v12l9.5-6z" fill="currentColor" stroke="none"/>',
  repost: '<path d="m17 2 4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="m7 22-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>',
  bookmark: '<path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>',
  flag: '<path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/><path d="M4 22v-7"/>',
  link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
  share: '<path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="m16 6-4-4-4 4"/><path d="M12 2v13"/>',
  eyeOff: '<path d="M9.9 4.2A10 10 0 0 1 12 4c6.5 0 10 8 10 8a17 17 0 0 1-2.2 3.2M6.6 6.6A17 17 0 0 0 2 12s3.5 8 10 8a10 10 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="m2 2 20 20"/>',
  callIn: '<path d="M17 7 7 17"/><path d="M15 17H7V9"/>',
  callOut: '<path d="M7 17 17 7"/><path d="M9 7h8v8"/>',
  callMissed: '<path d="m3 7 7 7 4-4 7 7"/><path d="M21 11v6h-6"/>',
  callNoAnswer: '<path d="M8 16 17 7"/><path d="M10 7h7v7"/><path d="m3 15 6 6"/><path d="m9 15-6 6"/>',
  headphones: '<path d="M4.3 13.2a7.7 7.7 0 0 1 15.4 0" stroke-width="2.3"/><g fill="currentColor" stroke="none"><rect x="4.1" y="12.6" width="3.1" height="8" rx="1.55"/><rect x="2" y="14.4" width="1.5" height="4.4" rx=".75"/><rect x="16.8" y="12.6" width="3.1" height="8" rx="1.55"/><rect x="20.5" y="14.4" width="1.5" height="4.4" rx=".75"/><rect x="8.5" y="15.5" width=".9" height="3" rx=".45"/><rect x="10" y="14" width=".9" height="6" rx=".45"/><rect x="11.55" y="12.5" width=".9" height="9" rx=".45"/><rect x="13.1" y="14" width=".9" height="6" rx=".45"/><rect x="14.6" y="15.5" width=".9" height="3" rx=".45"/></g>',
  arrowLeft: '<path d="M20 12H5"/><path d="m11 6-6 6 6 6"/>',
  arrowRight: '<path d="M4 12h15"/><path d="m13 6 6 6-6 6"/>',
  download: '<path d="M12 3v11"/><path d="m7.5 10 4.5 4.5 4.5-4.5"/><path d="M4 14v3.5A2.5 2.5 0 0 0 6.5 20h11a2.5 2.5 0 0 0 2.5-2.5V14"/>',
  skipNext: '<path d="m5 4 11 8-11 8z" fill="currentColor"/><path d="M19 5v14"/>',
  skipPrev: '<path d="M19 4 8 12l11 8z" fill="currentColor"/><path d="M5 5v14"/>',
  chevDown: '<path d="m6 9 6 6 6-6"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  bellOff: '<path d="M13.7 21a2 2 0 0 1-3.4 0M18.6 13A17.9 17.9 0 0 1 18 8M6.3 6.3A6 6 0 0 0 6 8c0 7-3 9-3 9h14M18 8a6 6 0 0 0-9.3-5"/><path d="M2 2l20 20"/>',
  flash: '<path d="M13 2 4 14h7l-1 8 9-12h-7z"/>',
  flashOff: '<path d="M13 2 9.5 6.7M7.6 9.3 4 14h7l-1 8 4.3-5.7M16.5 12H19l-2 2.7M13 2l-.6 4.9"/><path d="M3 3l18 18"/>',
  timer: '<circle cx="12" cy="13" r="8"/><path d="M12 9v4l2.5 2M9 2h6"/>',
  camera: '<path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.5"/>',
  flip: '<path d="M4 9a8 8 0 0 1 14.3-3.2L20 8"/><path d="M20 3v5h-5"/><path d="M20 15a8 8 0 0 1-14.3 3.2L4 16"/><path d="M4 21v-5h5"/>',
  pen: '<path d="M4 20c3 0 4-1.5 5-3l9.5-9.5a2.1 2.1 0 0 0-3-3L6 14c-1.5 1-3 2-2 6z"/>',
  type: '<path d="M5 6V4h14v2M12 4v16M9 20h6"/>',
  sticker: '<path d="M14 3H6a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h8l7-7V6a3 3 0 0 0-3-3z"/><path d="M14 21v-4a3 3 0 0 1 3-3h4"/><circle cx="9" cy="10" r="1"/><circle cx="15" cy="10" r="1"/>',
  filter: '<circle cx="9" cy="9" r="5.5"/><circle cx="15" cy="9" r="5.5"/><circle cx="12" cy="15" r="5.5"/>',
  faceScan: '<path d="M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2"/><path d="M9.5 9.5v1M14.5 9.5v1"/><path d="M9.5 14.5c1.4 1.2 3.6 1.2 5 0"/>',
  star: '<path d="M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z"/>',
  wifiOff: '<path d="M2 8.8a15 15 0 0 1 4.2-2.6M10.7 5.1A15 15 0 0 1 22 8.8M5 12.6a10 10 0 0 1 3.9-2.2M15.5 10.6a10 10 0 0 1 3.5 2M8.6 16.1a5 5 0 0 1 6.8 0"/><circle cx="12" cy="19.6" r="1" fill="currentColor"/><path d="m3 3 18 18"/>',
  pin: '<path d="M12 21s-7-6.2-7-11.5a7 7 0 0 1 14 0C19 14.8 12 21 12 21z"/><circle cx="12" cy="9.5" r="2.5"/>',
  link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/>',
};
export function icon(name, size = 24, cls = '') {
  return h('span', { class: 'ic ' + cls, 'aria-hidden': 'true',
    html: `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${P[name] || ''}</svg>` });
}

export function go(hash) { if (location.hash === hash) window.dispatchEvent(new HashChangeEvent('hashchange')); else location.hash = hash; }

export function debounce(fn, ms = 250) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

export function timeAgo(ts) {
  const s = Math.max(1, Math.floor((Date.now() - new Date(ts).getTime()) / 1000));
  if (s < 60) return s + 's';
  if (s < 3600) return Math.floor(s / 60) + 'm';
  if (s < 86400) return Math.floor(s / 3600) + 'h';
  if (s < 604800) return Math.floor(s / 86400) + 'd';
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: s > 31536000 ? 'numeric' : undefined });
}
export function clock(ts) { return new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); }
export function compact(n) {
  if (n < 1000) return String(n);
  if (n < 1e6) return (n / 1000).toFixed(n < 1e4 ? 1 : 0).replace(/\.0$/, '') + 'K';
  return (n / 1e6).toFixed(n < 1e7 ? 1 : 0).replace(/\.0$/, '') + 'M';
}
export function plural(n, word) { return `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`; }

export function longPress(el, fn, ms = 700) {
  let t;
  const start = (e) => { t = setTimeout(() => { t = null; fn(e); }, ms); };
  const cancel = () => { if (t) clearTimeout(t); t = null; };
  el.addEventListener('pointerdown', start);
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => el.addEventListener(ev, cancel));
  el.addEventListener('contextmenu', e => e.preventDefault());
}

// ---------- feedback ----------
export function toast(msg, kind = '') {
  const t = h('div', { class: 'toast ' + kind }, msg);
  document.body.append(t);
  requestAnimationFrame(() => t.classList.add('show'));
  setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 2800);
}
export function errMsg(e) { return e?.message || e?.error_description || String(e); }
let offlineToastAt = 0;
export function fail(e) {
  console.error(e);
  if (isOffline() || isNetworkError(e)) {
    // one calm notice instead of an error for every request that needs the internet
    if (Date.now() - offlineToastAt > 8000) { offlineToastAt = Date.now(); toast('You are offline. This needs an internet connection.'); }
    return;
  }
  toast(errMsg(e), 'error');
}

export function modal(title, body, { onClose, wide } = {}) {
  const close = () => { wrap.remove(); onClose && onClose(); };
  const wrap = h('div', { class: 'modal-wrap', onclick: (e) => { if (e.target === wrap) close(); } },
    h('div', { class: 'modal' + (wide ? ' wide' : '') },
      h('div', { class: 'modal-head' }, h('strong', {}, title),
        h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: close }, icon('x', 20))),
      h('div', { class: 'modal-body' }, body)));
  document.body.append(wrap);
  return { close, el: wrap };
}
export function confirmDialog(text, okLabel = 'Confirm', danger = true) {
  return new Promise(res => {
    const m = modal('Confirm', [
      h('p', { class: 'muted' }, text),
      h('div', { class: 'row end gap' },
        h('button', { class: 'btn ghost', onclick: () => { res(false); m.close(); } }, 'Cancel'),
        h('button', { class: 'btn ' + (danger ? 'danger' : 'primary'), onclick: () => { res(true); m.close(); } }, okLabel)),
    ], { onClose: () => res(false) });
  });
}
export function sheet(titleOrActions, maybeActions) {
  const title = Array.isArray(titleOrActions) ? '' : titleOrActions;
  const actions = Array.isArray(titleOrActions) ? titleOrActions : maybeActions;
  const m = modal(title, h('div', { class: 'sheet' }, actions.map(a =>
    h('button', { class: 'sheet-item' + (a.danger ? ' danger' : ''), onclick: () => { m.close(); a.run(); } }, a.label))));
  return m;
}
export function busy(btn, on, label) {
  if (on) { btn.dataset.label = btn.textContent; btn.disabled = true; btn.textContent = label || 'Please wait...'; }
  else { btn.disabled = false; btn.textContent = btn.dataset.label || btn.textContent; }
}

// ---------- media ----------
const urlCache = new Map();
export async function signUrls(paths) {
  const now = Date.now();
  const need = [...new Set(paths.filter(p => p && !(urlCache.get(p)?.exp > now)))];
  for (let i = 0; i < need.length; i += 100) {
    const chunk = need.slice(i, i + 100);
    const { data, error } = await sb.storage.from('media').createSignedUrls(chunk, 3600);
    if (error) { console.error(error); continue; }
    data.forEach(d => { if (d.signedUrl) urlCache.set(d.path, { url: d.signedUrl, exp: now + 55 * 60 * 1000 }); });
  }
  return (p) => urlCache.get(p)?.url || '';
}
export async function mediaUrl(path) { if (!path) return ''; return (await signUrls([path]))(path); }

export function kindOf(file) {
  const t = (file.type || '').split(';')[0];
  if (t.startsWith('image/')) return 'image';
  if (t.startsWith('video/')) return 'video';
  if (t.startsWith('audio/')) return 'audio';
  return null;
}
const EXT = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'video/mp4': 'mp4',
  'video/webm': 'webm', 'video/quicktime': 'mov', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a',
  'audio/aac': 'aac', 'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/wav': 'wav' };
const MAX_BYTES = 50 * 1024 * 1024;

async function shrinkImage(file) {
  const t = file.type.split(';')[0];
  if (t === 'image/gif' || file.size < 400 * 1024) return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.86));
    return blob && blob.size < file.size ? new File([blob], 'image.jpg', { type: 'image/jpeg' }) : file;
  } catch { return file; }
}

export async function uploadFile(file) {
  if (kindOf(file) === 'image') file = await shrinkImage(file);
  const type = (file.type || '').split(';')[0];
  if (!EXT[type]) throw new Error('Unsupported file type: ' + (type || 'unknown'));
  if (file.size > MAX_BYTES) throw new Error('File is larger than 50 MB');
  const path = `${state.me.id}/${crypto.randomUUID()}.${EXT[type]}`;
  const { error } = await sb.storage.from('media').upload(path, file, { contentType: type, upsert: false });
  if (error) throw error;
  return path;
}

export function avatar(path, size = 32, ringCls = '') {
  const img = h('img', { alt: '', loading: 'lazy' });
  const el = h('div', { class: 'av ' + ringCls, style: `width:${size}px;height:${size}px` }, img);
  if (path) mediaUrl(path).then(u => { if (u) img.src = u; else el.classList.add('empty'); });
  else el.classList.add('empty');
  return el;
}

// Autoplay muted videos when on screen, pause when off
export const videoObserver = new IntersectionObserver(entries => {
  for (const e of entries) {
    const v = e.target;
    if (e.isIntersecting && e.intersectionRatio > 0.6) v.play().catch(() => {});
    else v.pause();
  }
}, { threshold: [0, 0.6, 1] });

export function mediaEl(item, { autoplay = true, controls = false, cls = '' } = {}) {
  if (item.type === 'video') {
    const v = h('video', { class: cls, playsinline: true, muted: true, loop: true, preload: 'metadata', controls });
    v.muted = true;
    mediaUrl(item.path).then(u => { v.src = u; });
    if (autoplay) videoObserver.observe(v);
    v.addEventListener('click', () => { v.muted = !v.muted; if (v.paused) v.play().catch(() => {}); });
    return v;
  }
  if (item.type === 'audio') {
    const a = h('audio', { controls: true, preload: 'metadata', class: cls });
    mediaUrl(item.path).then(u => { a.src = u; });
    return a;
  }
  const img = h('img', { class: cls, alt: '', loading: 'lazy' });
  mediaUrl(item.path).then(u => { img.src = u; });
  return img;
}

// Voice / audio recorder. Returns { start(), stop() -> Promise<File> }
export async function createRecorder() {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error('Recording is not supported in this browser');
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const mime = ['audio/webm', 'audio/mp4', 'audio/ogg'].find(t => MediaRecorder.isTypeSupported(t)) || '';
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  const chunks = [];
  rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  return {
    start() { rec.start(); },
    stop() {
      return new Promise(res => {
        rec.onstop = () => {
          stream.getTracks().forEach(t => t.stop());
          const type = (rec.mimeType || mime || 'audio/webm').split(';')[0];
          res(new File([new Blob(chunks, { type })], 'voice.' + (EXT[type] || 'webm'), { type }));
        };
        rec.stop();
      });
    },
    cancel() { try { rec.stop(); } catch {} stream.getTracks().forEach(t => t.stop()); },
  };
}

// ---------- user picking (DMs, groups, sharing) ----------
export async function searchUsers(q, limit = 20) {
  q = q.trim().replace(/[%_,()]/g, '');
  if (!q) return [];
  const { data, error } = await sb.from('profiles').select('id,username,full_name,avatar_path')
    .or(`username.ilike.%${q}%,full_name.ilike.%${q}%`).neq('id', state.me.id).limit(limit);
  if (error) throw error;
  return data;
}
export function userRow(u, right) {
  return h('div', { class: 'user-row' }, avatar(u.avatar_path, 44),
    h('div', { class: 'grow' }, h('div', { class: 'strong' }, u.username), h('div', { class: 'muted small' }, u.full_name || '')),
    right || null);
}
