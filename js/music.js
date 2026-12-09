// Music: search bar and the most popular artists right now (live charts from Deezer's public catalog).
import { sb, state, h, icon, go, toast, fail, confirmDialog, debounce, compact, busy, modal, sheet, uploadFile, mediaUrl, signUrls } from './core.js';
import { player as gp } from './player.js';
import { sendToChats } from './feed.js';
import { openStoryWith } from './create.js';
import { isOffline } from './offline.js';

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
  if (t.audioPath) { t.url = await mediaUrl(t.audioPath); if (t.coverPath) t.cover = await mediaUrl(t.coverPath); }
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
  url: t.url, license: t.license || null, licenseUrl: t.licenseUrl || null, source: t.source || null, preview: !!t.preview,
  ...(t.dbId ? { dbId: t.dbId, ownerId: t.ownerId, audioPath: t.audioPath, coverPath: t.coverPath || null, allowDownload: t.allowDownload } : {}) });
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

// ---------- playing: the app-wide player, with the list a song sits in as its queue ----------
const P = {
  play(t, row) {
    const list = row?.parentElement ? [...row.parentElement.children].map(r => r._track).filter(Boolean) : [t];
    gp.play(t, list);
  },
};
function syncRows() {
  const id = gp.current?.id, playing = gp.playing;
  document.querySelectorAll('.mu-track[data-tid]').forEach(r => {
    const on = r.dataset.tid === id;
    r.classList.toggle('playing', on);
    const b = r.querySelector('.mu-play');
    if (b) { b.replaceChildren(icon(on && playing ? 'pause' : 'play', 18)); b.setAttribute('aria-label', on && playing ? 'Pause' : 'Play'); }
    if (!on) r.style.removeProperty('--p');
  });
}
window.addEventListener('lumen-player', syncRows);
window.addEventListener('lumen-player-time', (e) => {
  document.querySelectorAll('.mu-track[data-tid]').forEach(r => { if (r.dataset.tid === e.detail.id) r.style.setProperty('--p', e.detail.p.toFixed(3)); });
});

// ---------- sharing a song ----------
const shareData = (t) => ({ kind: 'track', ...trackData(t) });
async function songStoryImage(t) {
  const c = document.createElement('canvas'); c.width = 1080; c.height = 1920;
  const g = c.getContext('2d');
  const bg = g.createLinearGradient(0, 0, 1080, 1920); bg.addColorStop(0, '#1d1b2f'); bg.addColorStop(1, '#3a2d5c');
  g.fillStyle = bg; g.fillRect(0, 0, 1080, 1920);
  const src = t.coverBlob instanceof Blob ? URL.createObjectURL(t.coverBlob) : t.coverPath ? await mediaUrl(t.coverPath) : t.cover;
  let drew = false;
  if (src) {
    try {
      const blob = await fetch(src).then(r => { if (!r.ok) throw 0; return r.blob(); });
      const bmp = await createImageBitmap(blob);
      g.save(); g.filter = 'blur(60px) brightness(.55)'; g.drawImage(bmp, -200, -200, 1480, 2320); g.restore();
      g.save(); g.shadowColor = 'rgba(0,0,0,.45)'; g.shadowBlur = 60; g.beginPath(); g.roundRect(190, 480, 700, 700, 48); g.clip(); g.drawImage(bmp, 190, 480, 700, 700); g.restore();
      drew = true;
    } catch {}
  }
  if (!drew) {
    g.fillStyle = 'rgba(255,255,255,.08)'; g.beginPath(); g.roundRect(190, 480, 700, 700, 48); g.fill();
    g.strokeStyle = 'rgba(255,255,255,.85)'; g.lineWidth = 22; g.lineCap = 'round';
    g.beginPath(); g.moveTo(470, 980); g.lineTo(470, 680); g.lineTo(680, 640); g.lineTo(680, 930); g.stroke();
    g.fillStyle = 'rgba(255,255,255,.85)'; g.beginPath(); g.arc(430, 990, 55, 0, 7); g.fill(); g.beginPath(); g.arc(640, 940, 55, 0, 7); g.fill();
  }
  g.fillStyle = '#fff'; g.textAlign = 'center';
  g.font = '700 64px system-ui, sans-serif'; g.fillText(t.title.length > 26 ? t.title.slice(0, 25) + '…' : t.title, 540, 1310);
  g.fillStyle = 'rgba(255,255,255,.75)'; g.font = '500 44px system-ui, sans-serif'; g.fillText(t.creator.slice(0, 34), 540, 1385);
  return new Promise(res => c.toBlob(b => res(new File([b], 'song.jpg', { type: 'image/jpeg' })), 'image/jpeg', 0.9));
}
async function songToStory(t) {
  if (t.preview) return toast('Only full free songs can go in a story', 'error');
  toast('Preparing your story...');
  try {
    let audio = t.audio instanceof Blob ? t.audio : null;
    if (!audio) {
      const url = t.audioPath ? await mediaUrl(t.audioPath) : t.url;
      audio = await fetch(url).then(r => { if (!r.ok) throw 0; return r.blob(); });
    }
    if (audio.size > 45 * 1024 * 1024) return toast('This song is too long for a story', 'error');
    const type = audio.type && audio.type.startsWith('audio/') ? audio.type : 'audio/mpeg';
    const file = new File([audio], 'song.' + (type.split('/')[1] || 'mp3').replace('mpeg', 'mp3'), { type });
    const img = await songStoryImage(t);
    openStoryWith(img, { file, title: (t.title + ' · ' + t.creator).slice(0, 60) });
  } catch { toast('Could not prepare this song for a story', 'error'); }
}
export function shareSong(t) {
  const acts = [{ label: 'Send in a chat', run: () => sendToChats({ share: shareData(t) }, 'this song') }];
  if (!t.preview) acts.push({ label: 'Add to your story', run: () => songToStory(t) });
  acts.push({ label: 'Copy song info', run: async () => {
    try { await navigator.clipboard.writeText(`${t.title} - ${t.creator} (on Lumen)`); toast('Copied'); } catch { toast('Could not copy', 'error'); }
  } });
  if (navigator.share) acts.push({ label: 'Share to another app', run: () => navigator.share({ title: t.title, text: `${t.title} - ${t.creator}, listening on Lumen` }).catch(() => {}) });
  sheet(t.title, acts);
}
gp.setShare(shareSong);
function trackMenu(t, row) {
  const acts = [{ label: 'Share', run: () => shareSong(t) }];
  if (t.licenseUrl) acts.push({ label: 'License: ' + (LICENSE_NAMES[t.license] || t.license), run: () => window.open(t.licenseUrl, '_blank', 'noopener') });
  if (t.dbId && t.ownerId === state.me.id) acts.push({ label: 'Delete song', danger: true, run: () => deleteLumenTrack(t, row) });
  else if (t.dbId) acts.push({ label: 'Report', danger: true, run: () => reportMusic(t, row) });
  sheet(t.title, acts);
}

// A song row. Free songs get a "save to app" button; Deezer songs are previews only.
function trackRow(t, player, { onDelete, onUnsave } = {}) {
  const playBtn = h('button', { class: 'mu-play', 'aria-label': 'Play' }, icon('play', 18));
  const coverSrc = t.coverBlob instanceof Blob ? URL.createObjectURL(t.coverBlob) : t.cover;
  const badge = h('button', { class: 'mu-dl', 'aria-label': 'More options for ' + t.title, title: 'More', onclick: () => trackMenu(t, row) }, icon('more', 19));
  let action = null;
  if (onDelete) {
    action = h('button', { class: 'mu-dl', 'aria-label': 'Remove ' + t.title, title: 'Remove from downloads', onclick: () => onDelete(t, row) }, icon('trash', 19));
  } else if (!t.preview && t.allowDownload !== false) {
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
      h('span', { class: 'muted small' }, t.creator + (t.preview ? ' · preview' : t.duration ? ' · ' + mmss(t.duration) : ''))),
    mark, action, badge, playBtn);
  if (t.coverPath && !(t.coverBlob instanceof Blob)) mediaUrl(t.coverPath).then(u => { if (u) { const im = row.querySelector('img'); im.style.visibility = ''; im.src = u; } });
  playBtn.onclick = () => player.play(t, row, playBtn);
  row._track = t; row.dataset.tid = t.id;
  if (gp.current?.id === t.id) queueMicrotask(syncRows);
  return row;
}

// ---------- music people publish on Lumen ----------
const lumenTrack = (r) => ({ id: 'lu:' + r.id, dbId: r.id, ownerId: r.owner_id, title: r.title, creator: r.artist_name, duration: Number(r.duration) || 0,
  cover: '', coverPath: r.cover_path, audioPath: r.audio_path, url: '', allowDownload: r.allow_download, source: 'Lumen', license: null });
let reportedMusic = null;
async function lumenTracks({ q = '', before = null, limit = 10 } = {}) {
  reportedMusic = reportedMusic || sb.from('music_reports').select('track_id').eq('reporter_id', state.me.id).then(({ data }) => new Set((data || []).map(r => r.track_id)));
  let query = sb.from('music_tracks').select('*').order('created_at', { ascending: false }).limit(limit);
  if (before) query = query.lt('created_at', before);
  if (q) { const w = q.replace(/[%,()]/g, ' ').trim(); query = query.or(`title.ilike.%${w}%,artist_name.ilike.%${w}%`); }
  const [{ data, error }, hidden] = await Promise.all([query, reportedMusic]);
  if (error) throw error;
  await signUrls(data.flatMap(r => [r.cover_path].filter(Boolean)));
  return { rows: data.filter(r => !hidden.has(r.id)), last: data.length ? data[data.length - 1].created_at : null, more: data.length === limit };
}
async function deleteLumenTrack(t, row) {
  if (!await confirmDialog(`Delete "${t.title}"? It will be removed from Lumen for everyone.`, 'Delete')) return;
  const { error } = await sb.from('music_tracks').delete().eq('id', t.dbId);
  if (error) return fail(error);
  if (gp.current?.id === t.id) gp.stop();
  sb.storage.from('media').remove([t.audioPath, t.coverPath].filter(Boolean));
  row.remove(); toast('Song deleted');
}
function reportMusic(t, row) {
  const reasons = [['not_theirs', 'They do not own this music'], ['spam', 'Spam'], ['hate', 'Hate speech'], ['nudity', 'Sexual content'], ['violence', 'Violence'], ['other', 'Something else']];
  const m = modal('Why are you reporting this song?', h('div', { class: 'sheet' }, reasons.map(([k, label]) =>
    h('button', { class: 'sheet-item', onclick: async () => {
      m.close();
      const { error } = await sb.from('music_reports').insert({ track_id: t.dbId, reason: k });
      if (error && error.code !== '23505') return fail(error);
      reportedMusic = null; row.remove();
      toast('Thanks for reporting. This song is hidden for you.');
    } }, label))));
}

// Publish your own music
const MUSIC_GENRES = ['Pop', 'Hip hop', 'Rap', 'R&B', 'Rock', 'Electronic', 'Lo-fi', 'Jazz', 'Acoustic', 'Classical', 'Reggae', 'Afro', 'Rai', 'Chaabi', 'Gnawa', 'Arabic', 'Latin', 'Metal', 'Folk', 'Other'];
export function viewUploadMusic(root) {
  let audioFile = null, coverFile = null, duration = 0;
  const audioName = h('span', { class: 'muted small' }, 'MP3, M4A, WAV or OGG · up to 50 MB');
  const audioIn = h('input', { type: 'file', accept: 'audio/*', hidden: true });
  const pickAudio = h('button', { class: 'up-pick', type: 'button', onclick: () => audioIn.click() }, h('span', { class: 'up-pick-ic' }, icon('music', 24)),
    h('span', { class: 'grow' }, h('strong', {}, 'Choose your song'), audioName));
  const coverImg = h('img', { alt: '', hidden: true });
  const coverIn = h('input', { type: 'file', accept: 'image/*', hidden: true });
  const pickCover = h('button', { class: 'up-cover', type: 'button', 'aria-label': 'Add a cover picture', onclick: () => coverIn.click() }, coverImg, h('span', { class: 'up-cover-hint' }, icon('camera', 22), 'Cover'));
  const title = h('input', { class: 'input', maxlength: 120, placeholder: 'Song title', required: true });
  const artist = h('input', { class: 'input', maxlength: 80, placeholder: 'Artist name', value: state.me.full_name || state.me.username, required: true });
  const genre = h('select', { class: 'input' }, h('option', { value: '' }, 'Genre (optional)'), ...MUSIC_GENRES.map(g => h('option', { value: g }, g)));
  const allowDl = h('input', { type: 'checkbox', class: 'switch', checked: true });
  const rights = h('input', { type: 'checkbox' });
  const publish = h('button', { class: 'btn primary block', type: 'submit' }, 'Publish');
  const form = h('form', { class: 'up-form' },
    pickAudio, audioIn,
    h('div', { class: 'up-row' }, pickCover, coverIn, h('div', { class: 'grow up-fields' }, title, artist)),
    genre,
    h('label', { class: 'rs-row' }, h('span', { class: 'grow' }, h('strong', {}, 'Let people download it'), h('div', { class: 'muted small' }, 'They can keep it in the app and play it offline')), allowDl),
    h('label', { class: 'up-rights' }, rights, h('span', {}, 'This is my own music, or I have the rights to publish it. I understand that songs reported as someone else\'s work can be removed.')),
    publish);
  root.append(h('header', { class: 'page-head mu-head' },
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/music') }, icon('back', 26)),
    h('strong', { class: 'grow center' }, 'Publish your music'), h('span', { style: 'width:40px' })), h('div', { class: 'music' }, form));

  audioIn.onchange = () => {
    let f = audioIn.files[0]; if (!f) return;
    const t = (f.type || '').split(';')[0];
    if (t === 'audio/x-wav' || t === 'audio/wave' || t === 'audio/vnd.wave') f = new File([f], f.name, { type: 'audio/wav' });
    if (t === 'audio/mp3') f = new File([f], f.name, { type: 'audio/mpeg' });
    if (!f.type.startsWith('audio/')) return toast('Choose an audio file', 'error');
    if (f.size > 50 * 1024 * 1024) return toast('The song is larger than 50 MB', 'error');
    audioFile = f;
    const probe = new Audio(); probe.preload = 'metadata'; probe.src = URL.createObjectURL(f);
    probe.onloadedmetadata = () => { duration = isFinite(probe.duration) ? Math.round(probe.duration) : 0; audioName.textContent = f.name + (duration ? ' · ' + mmss(duration) : ''); URL.revokeObjectURL(probe.src); };
    probe.onerror = () => { audioName.textContent = f.name; };
    audioName.textContent = f.name;
    pickAudio.classList.add('on');
    if (!title.value) title.value = f.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim().slice(0, 120);
  };
  coverIn.onchange = () => {
    const f = coverIn.files[0]; if (!f) return;
    if (!f.type.startsWith('image/')) return toast('Choose a picture', 'error');
    coverFile = f; coverImg.src = URL.createObjectURL(f); coverImg.hidden = false; pickCover.classList.add('on');
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!audioFile) return toast('Choose your song first', 'error');
    if (!title.value.trim() || !artist.value.trim()) return toast('Add a title and an artist name', 'error');
    if (!rights.checked) return toast('Confirm that you have the rights to publish this song', 'error');
    busy(publish, true, 'Publishing...');
    const uploaded = [];
    try {
      const audioPath = await uploadFile(audioFile); uploaded.push(audioPath);
      const coverPath = coverFile ? await uploadFile(coverFile) : null; if (coverPath) uploaded.push(coverPath);
      const { error } = await sb.from('music_tracks').insert({ title: title.value.trim(), artist_name: artist.value.trim(), genre: genre.value || null,
        duration, audio_path: audioPath, cover_path: coverPath, allow_download: allowDl.checked, rights_confirmed: true });
      if (error) throw error;
      toast('Your song is live on Lumen');
      go('#/music');
    } catch (err) {
      if (uploaded.length) sb.storage.from('media').remove(uploaded);
      busy(publish, false); fail(err);
    }
  };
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
  if (isOffline()) return viewDownloads(root, cleanups);   // without internet only downloaded songs can play
  const player = P;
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
  const lumenList = h('div', { class: 'mu-tracks' }, h('div', { class: 'spinner' }));
  const lumenMore = h('button', { class: 'btn ghost block mu-more', hidden: true }, 'Show more');
  const lumenSec = h('section', { class: 'mu-lumen' },
    h('h3', { class: 'mu-title' }, 'New on Lumen'),
    h('p', { class: 'muted small mu-sub' }, 'Songs people published here.'), lumenList, lumenMore);
  let lumenLast = null;
  const loadLumen = async (first) => {
    try {
      const r = await lumenTracks({ before: first ? null : lumenLast });
      lumenLast = r.last;
      if (first) lumenList.replaceChildren();
      lumenList.append(...r.rows.map(x => trackRow(lumenTrack(x), player)));
      lumenMore.hidden = !r.more;
      if (first && !r.rows.length) lumenList.replaceChildren(h('button', { class: 'mu-publish-cta', onclick: () => go('#/music/upload') },
        h('span', { class: 'mu-dl-ic' }, icon('add', 22)), h('span', { class: 'grow' }, h('strong', {}, 'Publish your music'), h('span', { class: 'muted small' }, 'Be the first to share a song on Lumen'))));
    } catch (e) { if (first) lumenList.replaceChildren(h('p', { class: 'muted small' }, 'Could not load songs.')); }
  };
  lumenMore.onclick = async () => { lumenMore.disabled = true; await loadLumen(false); lumenMore.disabled = false; };
  loadLumen(true);
  const home = h('div', {}, popular, h('hr', { class: 'mu-line' }), lumenSec, h('hr', { class: 'mu-line' }), free);
  root.append(h('div', { class: 'music' }, bar, h('hr', { class: 'mu-line' }), results, home));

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
    const lumenBox = h('div', { class: 'mu-tracks' });
    const lumenHead = h('h3', { class: 'mu-title', hidden: true }, 'On Lumen');
    lumenTracks({ q, limit: 20 }).then(r => { if (my !== seq || !r.rows.length) return; lumenHead.hidden = false; lumenBox.replaceChildren(...r.rows.map(x => trackRow(lumenTrack(x), player))); }).catch(() => {});
    results.replaceChildren(
      lumenHead, lumenBox,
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
  const player = P;
  const list = h('div', { class: 'mu-tracks free' }, h('div', { class: 'spinner' }));
  const note = h('p', { class: 'muted small center mu-note' });
  root.append(h('header', { class: 'page-head mu-head' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/music') }, icon('back', 26)),
    h('strong', { class: 'grow center' }, 'Saved'), h('span', { style: 'width:40px' })),
    h('div', { class: 'music' }, list, note));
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
  const player = P;
  const list = h('div', { class: 'mu-tracks free' }, h('div', { class: 'spinner' }));
  const usage = h('p', { class: 'muted small center mu-note' });
  root.append(h('header', { class: 'page-head mu-head' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/music') }, icon('back', 26)),
    h('strong', { class: 'grow center' }, 'Downloads'), h('span', { style: 'width:40px' })),
    h('div', { class: 'music' }, list, usage));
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
    if (gp.current?.id === t.id) gp.stop();
    await deleteTrack(t.id); row.remove(); draw();
  }
  draw();
}

export async function viewArtist(root, cleanups, id) {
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
  const tracks = (top.data || []).filter(t => t.preview).map(deezerTrack);
  const fans = artist.nb_fan || 0;
  const list = h('div', { class: 'mu-tracks ranked' }, ...tracks.map(t => trackRow(t, P)));
  body.replaceChildren(
    h('div', { class: 'mu-hero' },
      h('img', { class: 'mu-hero-pic', src: artist.picture_xl || artist.picture_big, alt: artist.name, referrerpolicy: 'no-referrer' }),
      h('h1', { class: 'mu-hero-name' }, artist.name),
      h('p', { class: 'mu-listeners' }, h('strong', {}, fans.toLocaleString()), ' fans'),
      h('p', { class: 'muted small' }, `${compact(fans)} people follow ${artist.name} on Deezer · ${artist.nb_album || 0} albums`),
      tracks.length ? h('button', { class: 'btn primary mu-playall', onclick: () => gp.play(tracks[0], tracks) }, icon('play', 16), ' Play') : null),
    h('hr', { class: 'mu-line' }),
    h('h3', { class: 'mu-title' }, 'Popular'),
    tracks.length ? list : h('p', { class: 'muted' }, 'No songs found.'),
    h('p', { class: 'muted small center mu-note' }, 'Song previews are 30 seconds, provided by Deezer.'));
}

// Songs someone published, for the Music tab on their profile
export function userMusic(userId) {
  const list = h('div', { class: 'mu-tracks pf-music' }, h('div', { class: 'spinner' }));
  sb.from('music_tracks').select('*').eq('owner_id', userId).order('created_at', { ascending: false }).limit(200).then(({ data, error }) => {
    if (error) { list.replaceChildren(); return fail(error); }
    const mine = userId === state.me.id;
    list.replaceChildren(...(data.length ? data.map(r => trackRow(lumenTrack(r), P)) : [h('div', { class: 'pick-empty' }, icon('music', 36),
      h('strong', {}, mine ? 'Share your sound' : 'No songs yet'),
      mine ? h('button', { class: 'btn primary', onclick: () => go('#/music/upload') }, 'Publish a song') : h('p', { class: 'muted small' }, 'Songs they publish will show here.'))]));
  });
  return list;
}

// A shared song inside a chat: plays right there, through the app-wide player
export function trackShareCard(s) {
  const t = { ...s };
  delete t.kind;
  const img = h('img', { alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' });
  (t.coverPath ? mediaUrl(t.coverPath) : Promise.resolve(t.cover)).then(u => { if (u) img.src = u; else img.style.visibility = 'hidden'; });
  img.onerror = () => { img.style.visibility = 'hidden'; };
  const btn = h('button', { class: 'sc-play', 'aria-label': 'Play ' + t.title, onclick: (e) => { e.stopPropagation(); gp.play(t, [t]); } }, icon('play', 18));
  const card = h('div', { class: 'share-card track-share' },
    h('span', { class: 'sc-cover' }, img, h('span', { class: 'sc-note' }, icon('music', 13))),
    h('span', { class: 'sc-text' }, h('strong', {}, t.title), h('span', { class: 'muted small' }, t.creator + (t.preview ? ' · preview' : ''))),
    btn);
  let shown = false;
  const paint = () => {
    if (card.isConnected) shown = true;
    else if (shown) { window.removeEventListener('lumen-player', paint); return; }   // the chat was closed
    const on = gp.current?.id === t.id && gp.playing; btn.replaceChildren(icon(on ? 'pause' : 'play', 18)); card.classList.toggle('playing', gp.current?.id === t.id);
  };
  window.addEventListener('lumen-player', paint);
  paint();
  return card;
}
