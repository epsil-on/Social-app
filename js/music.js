// Music: search bar and the most popular artists right now (live charts from Deezer's public catalog).
import { sb, state, h, icon, go, toast, fail, confirmDialog, debounce, compact } from './core.js';

// Deezer's public API has no CORS headers, so it is read through JSONP.
function deezer(path, params = {}) {
  return new Promise((resolve, reject) => {
    const cb = '__dz' + Math.random().toString(36).slice(2);
    const qs = new URLSearchParams({ ...params, output: 'jsonp', callback: cb });
    const s = document.createElement('script');
    const done = () => { delete window[cb]; s.remove(); clearTimeout(t); };
    const t = setTimeout(() => { done(); reject(new Error('Music service did not answer')); }, 10000);
    window[cb] = (d) => { done(); d?.error ? reject(new Error(d.error.message || 'Music service error')) : resolve(d); };
    s.onerror = () => { done(); reject(new Error('Could not reach the music service')); };
    s.src = `https://api.deezer.com/${path}?${qs}`;
    document.head.append(s);
  });
}

// Charts sometimes include kids' songs, audiobooks or podcasts; keep it to singers and music makers.
const NOT_ARTIST = /enfant|bébé|bebe|kids|comptine|nursery|lullab|berceuse|hörspiel|horspiel|\?\?\?|audiobook|podcast|white noise|bruit blanc|meditation/i;

let chartCache = null;
async function popularArtists() {
  if (chartCache && Date.now() - chartCache.at < 30 * 60 * 1000) return chartCache.list;
  const [local, pop, rap] = await Promise.all([
    deezer('chart/0/artists', { limit: 40 }),
    deezer('chart/132/artists', { limit: 20 }).catch(() => ({ data: [] })),
    deezer('chart/116/artists', { limit: 20 }).catch(() => ({ data: [] })),
  ]);
  const seen = new Set(), list = [];
  for (const a of [...(local.data || []), ...(pop.data || []), ...(rap.data || [])]) {
    if (!a?.id || seen.has(a.id) || NOT_ARTIST.test(a.name) || !a.picture_medium) continue;
    seen.add(a.id); list.push(a);
    if (list.length >= 20) break;
  }
  chartCache = { at: Date.now(), list };
  return list;
}

function artistCircle(a) {
  return h('button', { class: 'mu-artist', title: a.name, onclick: () => go('#/music/artist/' + a.id) },
    h('img', { src: a.picture_medium, alt: a.name, loading: 'lazy', referrerpolicy: 'no-referrer' }),
    h('span', {}, a.name));
}


const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

// ---------- free music sources (only licenses that allow free download and reuse) ----------
const LICENSE_NAMES = { cc0: 'Public domain (CC0)', pdm: 'Public domain', by: 'CC BY', 'by-sa': 'CC BY-SA' };
function licenseKey(url = '') {
  url = url.toLowerCase();
  if (url.includes('publicdomain/zero')) return 'cc0';
  if (url.includes('publicdomain')) return 'pdm';
  if (url.includes('/by-sa/')) return 'by-sa';
  if (url.includes('/by/')) return 'by';
  return null;   // NC / ND / unknown licenses are left out
}

// Openverse: Creative Commons music (mostly Jamendo). Anonymous access stops after ~12 pages per query.
async function openverse(q, page) {
  const qs = new URLSearchParams({ category: 'music', license: 'cc0,pdm,by,by-sa', page_size: '20', page: String(page), mature: 'false' });
  if (q) qs.set('q', q);
  const r = await fetch('https://api.openverse.org/v1/audio/?' + qs);
  if (r.status === 401 || r.status === 400) return { tracks: [], done: true };
  if (!r.ok) throw new Error('Could not load free music');
  const d = await r.json();
  const tracks = (d.results || []).filter(t => t.url && ['cc0', 'pdm', 'by', 'by-sa'].includes(t.license)).map(t => ({
    id: 'ov:' + t.id, title: t.title || 'Untitled', creator: t.creator || 'Unknown artist', duration: t.duration ? t.duration / 1000 : 0,
    cover: t.thumbnail || '', url: t.url, license: t.license, licenseUrl: t.license_url, source: 'Jamendo',
  }));
  return { tracks, done: page >= (d.page_count || 1) || page >= 12 };
}

// Internet Archive netlabels: thousands of albums artists released for free.
const IA_LIC = '(licenseurl:*publicdomain* OR licenseurl:*\\/by\\/* OR licenseurl:*\\/by-sa\\/*)';
const iaEsc = (s) => s.replace(/[^\p{L}\p{N} '-]/gu, ' ').trim();
async function internetArchive(q, page, perAlbum = 3) {
  const rows = 8;
  let query = `collection:netlabels AND mediatype:audio AND format:"VBR MP3" AND ${IA_LIC}`;
  if (q) { const w = iaEsc(q); if (w) query += ` AND (title:(${w}) OR creator:(${w}) OR subject:(${w}))`; }
  const url = `https://archive.org/advancedsearch.php?q=${encodeURIComponent(query)}&fl[]=identifier&fl[]=title&fl[]=creator&fl[]=licenseurl&rows=${rows}&page=${page}&sort[]=downloads+desc&output=json`;
  const r = await fetch(url).then(x => x.json());
  const docs = r?.response?.docs || [];
  const albums = await Promise.all(docs.map(async (doc) => {
    const lic = licenseKey(doc.licenseurl); if (!lic) return [];
    try {
      const m = await fetch(`https://archive.org/metadata/${doc.identifier}`).then(x => x.json());
      const files = (m.files || []).filter(f => /\.mp3$/i.test(f.name) && f.source === 'original' || /\.mp3$/i.test(f.name) && f.format === 'VBR MP3');
      const seen = new Set();
      return files.filter(f => { const k = (f.title || f.name).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; })
        .slice(0, perAlbum).map(f => ({
          id: 'ia:' + doc.identifier + '/' + f.name,
          title: f.title || f.name.replace(/\.mp3$/i, '').replace(/^\d+[\s._-]*/, '').replace(/_/g, ' '),
          creator: f.artist || [].concat(doc.creator || m.metadata?.creator || 'Unknown artist')[0],
          duration: Number(f.length) || (String(f.length).includes(':') ? String(f.length).split(':').reduce((a, b) => a * 60 + Number(b), 0) : 0),
          cover: `https://archive.org/services/img/${doc.identifier}`,
          url: `https://archive.org/download/${doc.identifier}/${encodeURIComponent(f.name)}`,
          license: lic, licenseUrl: doc.licenseurl, source: 'Internet Archive',
        }));
    } catch { return []; }
  }));
  const total = r?.response?.numFound || 0;
  return { tracks: albums.flat(), done: page * rows >= total };
}

// ---------- your downloads: saved inside the app (IndexedDB), playable offline ----------
const DB_NAME = 'lumen-music', STORE = 'tracks';
let dbp = null;
function db() {
  dbp = dbp || new Promise((res, rej) => {
    const o = indexedDB.open(DB_NAME, 1);
    o.onupgradeneeded = () => o.result.createObjectStore(STORE, { keyPath: 'id' });
    o.onsuccess = () => res(o.result); o.onerror = () => rej(o.error);
  });
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(STORE, mode); const s = t.objectStore(STORE);
    const r = fn(s); t.oncomplete = () => res(r?.result); t.onerror = () => rej(t.error);
  });
}
const savedIds = new Set();   // downloaded (offline) songs
let savedLoaded = null;
async function loadSavedIds() {
  savedLoaded = savedLoaded || tx('readonly', s => s.getAllKeys()).then(keys => { (keys || []).forEach(k => savedIds.add(k)); });
  return savedLoaded;
}
const listSaved = () => tx('readonly', s => s.getAll()).then(a => (a || []).sort((x, y) => y.savedAt - x.savedAt));
async function saveTrack(t) {
  const audio = await fetch(t.url).then(r => { if (!r.ok) throw new Error(); return r.blob(); });
  const cover = t.cover ? await fetch(t.cover).then(r => r.ok ? r.blob() : null).catch(() => null) : null;
  navigator.storage?.persist?.().catch(() => {});
  await tx('readwrite', s => s.put({ ...t, audio, coverBlob: cover, savedAt: Date.now() }));
  savedIds.add(t.id);
}
async function deleteTrack(id) { await tx('readwrite', s => s.delete(id)); savedIds.delete(id); }

// ---------- saved songs: an online library kept with your account ----------
const bookmarkIds = new Set();
let bookmarksLoaded = null, bookmarksUser = null;
function loadBookmarks() {
  if (bookmarksUser !== state.me.id) { bookmarksLoaded = null; bookmarkIds.clear(); bookmarksUser = state.me.id; }
  bookmarksLoaded = bookmarksLoaded || sb.from('music_saves').select('track_id').eq('user_id', state.me.id).limit(5000)
    .then(({ data }) => { (data || []).forEach(r => bookmarkIds.add(r.track_id)); });
  return bookmarksLoaded;
}
const trackData = (t) => ({ id: t.id, title: t.title, creator: t.creator, duration: t.duration || 0, cover: typeof t.cover === 'string' ? t.cover : '',
  url: t.url, license: t.license || null, licenseUrl: t.licenseUrl || null, source: t.source || null, preview: !!t.preview });
async function toggleBookmark(t) {
  if (bookmarkIds.has(t.id)) {
    const { error } = await sb.from('music_saves').delete().eq('user_id', state.me.id).eq('track_id', t.id);
    if (error) throw error;
    bookmarkIds.delete(t.id); return false;
  }
  const { error } = await sb.from('music_saves').insert({ track_id: t.id, track: trackData(t) });
  if (error && error.code !== '23505') throw error;
  bookmarkIds.add(t.id); return true;
}

// ---------- one player for the music pages ----------
class Player {
  constructor(cleanups) {
    this.audio = new Audio(); this.audio.preload = 'none';
    this.current = null; this.objUrl = null;
    this.title = h('strong'); this.artist = h('span', { class: 'muted small' });
    this.btn = h('button', { class: 'mu-play', 'aria-label': 'Pause', onclick: () => this.toggle() }, icon('pause', 18));
    this.el = h('div', { class: 'mu-mini', hidden: true }, h('div', { class: 'mu-mini-text' }, this.title, this.artist), this.btn, h('i', { class: 'mu-mini-bar' }));
    const a = this.audio;
    a.addEventListener('play', () => this.sync()); a.addEventListener('pause', () => this.sync());
    a.addEventListener('timeupdate', () => {
      if (!this.current || !a.duration) return;
      const p = (a.currentTime / a.duration).toFixed(3);
      this.current.row.style.setProperty('--p', p); this.el.style.setProperty('--p', p);
    });
    a.addEventListener('ended', () => {
      const next = this.current?.row.nextElementSibling?.querySelector('.mu-play');
      if (next) next.click(); else this.sync();
    });
    a.addEventListener('error', () => { if (this.current) toast('Could not play this song', 'error'); });
    cleanups.push(() => { a.pause(); a.src = ''; if (this.objUrl) URL.revokeObjectURL(this.objUrl); });
  }
  setIcon(b, playing) { b.replaceChildren(icon(playing ? 'pause' : 'play', 18)); b.setAttribute('aria-label', playing ? 'Pause' : 'Play'); }
  sync() { const p = !this.audio.paused; if (this.current) this.setIcon(this.current.btn, p); this.setIcon(this.btn, p); }
  toggle() { this.audio.paused ? this.audio.play() : this.audio.pause(); }
  async play(t, row, btn) {
    if (this.current?.t.id === t.id && this.current.row === row) return this.toggle();
    if (t.id.startsWith('dz:')) {   // Deezer preview links expire, get a fresh one
      try { const fresh = await deezer('track/' + t.id.slice(3)); if (fresh.preview) t.url = fresh.preview; } catch {}
    }
    if (this.current) { this.current.row.classList.remove('playing'); this.setIcon(this.current.btn, false); }
    this.current = { t, row, btn };
    if (this.objUrl) { URL.revokeObjectURL(this.objUrl); this.objUrl = null; }
    if (t.audio instanceof Blob) { this.objUrl = URL.createObjectURL(t.audio); this.audio.src = this.objUrl; } else this.audio.src = t.url;
    this.audio.play().catch(() => {});
    row.classList.add('playing'); row.style.setProperty('--p', '0');
    this.title.textContent = t.title; this.artist.textContent = t.creator + (t.preview ? ' · 30 sec preview' : ''); this.el.hidden = false;
  }
}

// A song row. Free songs get a "save to app" button; Deezer songs are previews only.
function trackRow(t, player, { onDelete, onUnsave } = {}) {
  const playBtn = h('button', { class: 'mu-play', 'aria-label': 'Play' }, icon('play', 18));
  const coverSrc = t.coverBlob instanceof Blob ? URL.createObjectURL(t.coverBlob) : t.cover;
  const badge = t.preview ? h('span', { class: 'mu-lic' }, 'PREVIEW')
    : h('a', { class: 'mu-lic', href: t.licenseUrl, target: '_blank', rel: 'noopener', title: 'License: ' + (LICENSE_NAMES[t.license] || t.license) },
      t.license === 'cc0' || t.license === 'pdm' ? 'FREE' : t.license.toUpperCase());
  let action = null;
  if (onDelete) {
    action = h('button', { class: 'mu-dl', 'aria-label': 'Remove ' + t.title, title: 'Remove from downloads', onclick: () => onDelete(t, row) }, icon('trash', 19));
  } else if (!t.preview) {
    action = h('button', { class: 'mu-dl', title: 'Download to listen offline' });
    const paint = () => { const s = savedIds.has(t.id); action.classList.toggle('saved', s); action.replaceChildren(icon(s ? 'check' : 'download', 20)); action.setAttribute('aria-label', s ? 'Downloaded' : 'Download ' + t.title); };
    paint(); loadSavedIds().then(paint).catch(() => {});
    action.onclick = async () => {
      if (savedIds.has(t.id)) return toast('Already downloaded');
      action.disabled = true; action.classList.add('busy');
      try {
        await saveTrack(t); paint();
        toast(`Downloaded. It plays even offline. ${t.license === 'cc0' || t.license === 'pdm' ? '' : 'Credit ' + t.creator + ' if you share it.'}`);
      } catch { toast('Download failed. Try again', 'error'); }
      action.disabled = false; action.classList.remove('busy');
    };
  }
  let mark = null;
  if (!onDelete) {
    mark = h('button', { class: 'mu-dl mu-mark', title: 'Save to listen online' });
    const paintMark = () => { const on = bookmarkIds.has(t.id); mark.classList.toggle('on', on); mark.replaceChildren(icon('bookmark', 19)); mark.setAttribute('aria-label', on ? 'Remove from saved' : 'Save ' + t.title); };
    paintMark(); loadBookmarks().then(paintMark).catch(() => {});
    mark.onclick = async () => {
      mark.disabled = true;
      try {
        const on = await toggleBookmark(t); paintMark();
        toast(on ? 'Saved. Listen to it any time you are online' : 'Removed from saved');
        if (!on) onUnsave?.(t, row);
      } catch (e) { fail(e); }
      mark.disabled = false;
    };
  }
  const row = h('div', { class: 'mu-track' },
    h('img', { src: coverSrc || '', alt: '', loading: 'lazy', referrerpolicy: 'no-referrer', onerror: (e) => { e.target.style.visibility = 'hidden'; } }),
    h('div', { class: 'mu-track-text' },
      h('strong', {}, t.title),
      h('span', { class: 'muted small' }, t.creator + (t.duration ? ' · ' + mmss(t.duration) : ''))),
    badge, mark, action, playBtn);
  playBtn.onclick = () => player.play(t, row, playBtn);
  return row;
}

const deezerTrack = (t) => ({ id: 'dz:' + t.id, title: t.title_short || t.title, creator: t.artist?.name || '', duration: 30,
  cover: t.album?.cover_small || '', url: t.preview, preview: true });

const GENRES = [['', 'For you'], ['pop', 'Pop'], ['hip hop', 'Hip hop'], ['lofi', 'Lo-fi'], ['electronic', 'Electronic'], ['rock', 'Rock'],
  ['acoustic', 'Acoustic'], ['jazz', 'Jazz'], ['chill', 'Chill'], ['ambient', 'Ambient'], ['classical', 'Classical'], ['piano', 'Piano'],
  ['reggae', 'Reggae'], ['funk', 'Funk'], ['folk', 'Folk'], ['metal', 'Metal'], ['soul', 'Soul'], ['world', 'World']];

// A list that pulls from both free sources at once and mixes them.
function freeList(player, getQuery, { perArtist: cap = 2 } = {}) {
  let ovPage = 1, iaPage = 1, ovDone = false, iaDone = false, loading = false, seq = 0;
  let perArtist = new Map(), seen = new Set();
  const list = h('div', { class: 'mu-tracks free' });
  const sentinel = h('div', { class: 'mu-sentinel' });
  async function more() {
    if (loading || (ovDone && iaDone)) return;
    loading = true; const my = seq; const q = getQuery();
    const spin = h('div', { class: 'spinner' }); list.append(spin);
    const [ov, ia] = await Promise.allSettled([
      ovDone ? Promise.resolve({ tracks: [], done: true }) : openverse(q, ovPage),
      iaDone ? Promise.resolve({ tracks: [], done: true }) : internetArchive(q, iaPage),
    ]);
    spin.remove();
    if (my !== seq) { loading = false; return; }
    const a = ov.status === 'fulfilled' ? ov.value : { tracks: [], done: true };
    const b = ia.status === 'fulfilled' ? ia.value : { tracks: [], done: true };
    ovPage++; iaPage++; ovDone = a.done; iaDone = b.done;
    const mixed = [];
    for (let i = 0; i < Math.max(a.tracks.length, b.tracks.length); i++) { if (a.tracks[i]) mixed.push(a.tracks[i]); if (b.tracks[i]) mixed.push(b.tracks[i]); }
    const fresh = mixed.filter(t => {
      if (seen.has(t.id)) return false;
      const k = t.creator.toLowerCase(); const n = perArtist.get(k) || 0;
      if (n >= cap) return false;
      perArtist.set(k, n + 1); seen.add(t.id); return true;
    });
    list.append(...fresh.map(t => trackRow(t, player)));
    loading = false;
    if (!list.children.length && ovDone && iaDone) list.append(h('p', { class: 'muted center pad' }, 'No free songs found.'));
    else if (!fresh.length && !(ovDone && iaDone)) more();
  }
  function reset() { seq++; ovPage = iaPage = 1; ovDone = iaDone = false; loading = false; perArtist = new Map(); seen = new Set(); list.replaceChildren(); more(); }
  return { list, sentinel, more, reset };
}

export async function viewMusic(root, cleanups) {
  const player = new Player(cleanups);
  const input = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search songs and artists', autocomplete: 'off', enterkeyhint: 'search' });
  const clearBtn = h('button', { class: 'mu-clear', 'aria-label': 'Clear search', hidden: true }, icon('x', 16));
  const bar = h('label', { class: 'mu-search' }, icon('search', 20), input, clearBtn);
  const results = h('div', { class: 'mu-results', hidden: true });
  const row = h('div', { class: 'mu-row' }, ...Array.from({ length: 6 }, () => h('div', { class: 'mu-artist skel' }, h('i'), h('b'))));
  const popular = h('section', { class: 'mu-popular', 'aria-label': 'Popular artists' }, row);

  // Free music feed
  let genre = '';
  const chips = h('div', { class: 'mu-genres' });
  const feed = freeList(player, () => genre);
  const drawChips = () => chips.replaceChildren(...GENRES.map(([q, label]) =>
    h('button', { class: 'cat-chip' + (genre === q ? ' on' : ''), onclick: () => { if (genre !== q) { genre = q; drawChips(); feed.reset(); } } }, label)));
  drawChips();
  const free = h('section', { class: 'mu-free' },
    h('h3', { class: 'mu-title' }, 'Free music'),
    h('p', { class: 'muted small mu-sub' }, 'Full songs artists released for free. Save them or download them to listen offline.'),
    chips, feed.list, feed.sentinel);
  const home = h('div', {}, popular, h('hr', { class: 'mu-line' }), free);
  root.append(h('div', { class: 'music' }, bar, h('hr', { class: 'mu-line' }), results, home), player.el);

  popularArtists().then(list => {
    row.replaceChildren(...(list.length ? list.map(artistCircle) : [h('p', { class: 'muted small' }, 'No artists to show right now.')]));
  }).catch(e => row.replaceChildren(h('p', { class: 'muted small' }, e.message + '. Try again in a moment.')));

  // Search: artists, songs (previews) and free songs (full, can be saved)
  let searchFeed = null, seq = 0;
  const io = new IntersectionObserver(e => { if (e[0].isIntersecting) (results.hidden ? feed : searchFeed)?.more(); }, { rootMargin: '600px' });
  io.observe(feed.sentinel);
  cleanups.push(() => io.disconnect());
  const search = debounce(async () => {
    const q = input.value.trim();
    clearBtn.hidden = !q;
    if (!q) { results.hidden = true; home.hidden = false; results.replaceChildren(); return; }
    const my = ++seq;
    results.hidden = false; home.hidden = true;
    const artistsBox = h('div', { class: 'mu-row' }, h('div', { class: 'spinner' }));
    const songsBox = h('div', { class: 'mu-tracks' }, h('div', { class: 'spinner' }));
    searchFeed = freeList(player, () => q, { perArtist: 50 });
    results.replaceChildren(
      h('h3', { class: 'mu-title' }, 'Artists'), artistsBox,
      h('h3', { class: 'mu-title mu-gap' }, 'Songs'), songsBox,
      h('h3', { class: 'mu-title mu-gap' }, 'Free songs'), h('p', { class: 'muted small mu-sub' }, 'Full songs you can save or download'),
      searchFeed.list, searchFeed.sentinel);
    io.observe(searchFeed.sentinel);
    searchFeed.more();
    const [ar, tr] = await Promise.allSettled([deezer('search/artist', { q, limit: 15 }), deezer('search/track', { q, limit: 15 })]);
    if (my !== seq) return;
    const artists = ar.status === 'fulfilled' ? (ar.value.data || []).filter(a => a.picture_medium) : [];
    artistsBox.replaceChildren(...(artists.length ? artists.map(artistCircle) : [h('p', { class: 'muted small' }, 'No artists found')]));
    const songs = tr.status === 'fulfilled' ? (tr.value.data || []).filter(t => t.preview).map(deezerTrack) : [];
    songsBox.replaceChildren(...(songs.length ? songs.map(t => trackRow(t, player)) : [h('p', { class: 'muted small' }, 'No songs found')]));
  }, 350);
  input.addEventListener('input', search);
  clearBtn.onclick = (e) => { e.preventDefault(); input.value = ''; search(); input.focus(); };
}

export async function viewSavedMusic(root, cleanups) {
  const player = new Player(cleanups);
  const list = h('div', { class: 'mu-tracks free' }, h('div', { class: 'spinner' }));
  const note = h('p', { class: 'muted small center mu-note' });
  root.append(h('header', { class: 'page-head mu-head' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/music') }, icon('back', 26)),
    h('strong', { class: 'grow center' }, 'Saved'), h('span', { style: 'width:40px' })),
    h('div', { class: 'music' }, list, note), player.el);
  const { data, error } = await sb.from('music_saves').select('track_id,track').eq('user_id', state.me.id).order('created_at', { ascending: false }).limit(1000);
  if (error) { list.replaceChildren(); return fail(error); }
  await loadBookmarks(); loadSavedIds().catch(() => {});
  const empty = () => h('div', { class: 'pick-empty' }, icon('bookmark', 38), h('strong', {}, 'No saved songs yet'),
    h('p', { class: 'muted small' }, 'Tap the bookmark next to a song to keep it here. Saved songs play when you are online.'));
  const count = () => { const n = list.querySelectorAll('.mu-track').length; note.textContent = n ? `${n} song${n > 1 ? 's' : ''} · needs internet to play. Download a song to play it offline.` : ''; if (!n) list.replaceChildren(empty()); };
  list.replaceChildren(...(data.length ? data.map(r => trackRow(r.track, player, { onUnsave: (t, row) => { row.remove(); count(); } })) : [empty()]));
  count();
}

export async function viewDownloads(root, cleanups) {
  const player = new Player(cleanups);
  const list = h('div', { class: 'mu-tracks free' }, h('div', { class: 'spinner' }));
  const usage = h('p', { class: 'muted small center mu-note' });
  root.append(h('header', { class: 'page-head mu-head' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/music') }, icon('back', 26)),
    h('strong', { class: 'grow center' }, 'Downloads'), h('span', { style: 'width:40px' })),
    h('div', { class: 'music' }, list, usage), player.el);
  const draw = async () => {
    let items = [];
    try { items = await listSaved(); } catch { list.replaceChildren(h('p', { class: 'muted center pad' }, 'Downloads are not available in this browser.')); return; }
    list.replaceChildren(...(items.length ? items.map(t => trackRow(t, player, { onDelete })) : [h('div', { class: 'pick-empty' }, icon('download', 38),
      h('strong', {}, 'No downloads yet'), h('p', { class: 'muted small' }, 'Tap the download arrow next to a free song. Downloaded songs play even without internet.'))]));
    const bytes = items.reduce((n, t) => n + (t.audio?.size || 0) + (t.coverBlob?.size || 0), 0);
    usage.textContent = items.length ? `${items.length} song${items.length > 1 ? 's' : ''} · ${(bytes / 1048576).toFixed(1)} MB on this device, inside Lumen` : '';
  };
  async function onDelete(t, row) {
    if (!await confirmDialog(`Remove "${t.title}" from your downloads?`, 'Remove')) return;
    if (player.current?.t.id === t.id) player.audio.pause();
    await deleteTrack(t.id); row.remove(); draw();
  }
  draw();
}

export async function viewArtist(root, cleanups, id) {
  const audio = new Audio();
  audio.preload = 'none';
  let playing = null;   // { btn, row }
  cleanups.push(() => { audio.pause(); audio.src = ''; });

  const head = h('header', { class: 'page-head mu-head' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/music') }, icon('back', 26)),
    h('span', { class: 'grow' }));
  const body = h('div', { class: 'mu-artist-page' }, h('div', { class: 'spinner' }));
  root.append(head, body);

  let artist, top;
  try {
    [artist, top] = await Promise.all([deezer('artist/' + id), deezer(`artist/${id}/top`, { limit: 20 })]);
  } catch (e) {
    body.replaceChildren(h('p', { class: 'muted center pad' }, e.message));
    return;
  }
  const tracks = (top.data || []);
  const fans = artist.nb_fan || 0;

  const stop = () => {
    audio.pause();
    if (playing) { playing.row.classList.remove('playing'); playing.btn.replaceChildren(icon('play', 18)); playing.btn.setAttribute('aria-label', 'Play preview'); }
    playing = null;
  };
  audio.addEventListener('ended', stop);
  audio.addEventListener('timeupdate', () => {
    if (playing && audio.duration) playing.row.style.setProperty('--p', (audio.currentTime / audio.duration).toFixed(3));
  });

  const rows = tracks.map((t, i) => {
    const btn = h('button', { class: 'mu-play', 'aria-label': 'Play preview', disabled: !t.preview }, icon('play', 18));
    const row = h('div', { class: 'mu-track' },
      h('span', { class: 'mu-rank' }, String(i + 1)),
      h('img', { src: t.album?.cover_small || '', alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }),
      h('div', { class: 'mu-track-text' },
        h('strong', {}, t.title_short || t.title),
        h('span', { class: 'muted small' }, t.explicit_lyrics ? h('span', { class: 'mu-e', title: 'Explicit' }, 'E') : null, (t.album?.title || '') + ' · ' + mmss(t.duration || 0))),
      btn);
    btn.onclick = () => {
      if (playing?.btn === btn) {
        if (audio.paused) { audio.play(); btn.replaceChildren(icon('pause', 18)); } else { audio.pause(); btn.replaceChildren(icon('play', 18)); }
        return;
      }
      stop();
      audio.src = t.preview;
      audio.play().catch(() => {});
      playing = { btn, row };
      row.classList.add('playing'); row.style.setProperty('--p', '0');
      btn.replaceChildren(icon('pause', 18)); btn.setAttribute('aria-label', 'Pause preview');
    };
    return row;
  });

  body.replaceChildren(
    h('div', { class: 'mu-hero' },
      h('img', { class: 'mu-hero-pic', src: artist.picture_xl || artist.picture_big, alt: artist.name, referrerpolicy: 'no-referrer' }),
      h('h1', { class: 'mu-hero-name' }, artist.name),
      h('p', { class: 'mu-listeners' }, h('strong', {}, fans.toLocaleString()), ' fans'),
      h('p', { class: 'muted small' }, `${compact(fans)} people follow ${artist.name} on Deezer · ${artist.nb_album || 0} albums`)),
    h('hr', { class: 'mu-line' }),
    h('h3', { class: 'mu-title' }, 'Popular'),
    rows.length ? h('div', { class: 'mu-tracks' }, ...rows) : h('p', { class: 'muted' }, 'No songs found.'),
    h('p', { class: 'muted small center mu-note' }, 'Song previews are 30 seconds, provided by Deezer.'));
}

