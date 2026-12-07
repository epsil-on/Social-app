// One music player for the whole app. It keeps playing while you move between tabs,
// shows a mini player above the bottom bar and a full "Now playing" sheet, and talks to
// the phone's lock screen controls (Media Session).
import { h, icon, toast, modal, mediaUrl } from './core.js';

const mmss = (s) => `${Math.floor((s || 0) / 60)}:${String(Math.floor((s || 0) % 60)).padStart(2, '0')}`;
const audio = new Audio();
audio.preload = 'none';
let current = null, queue = [], index = -1, objUrl = null, mini = null, shareFn = null;

const emit = (type) => window.dispatchEvent(new CustomEvent('lumen-player', { detail: { type, id: current?.id || null, playing: !audio.paused } }));
export const player = {
  get current() { return current; },
  get playing() { return !!current && !audio.paused; },
  get progress() { return audio.duration ? audio.currentTime / audio.duration : 0; },
  audio,
  // The music page hands over its share menu so the full player can use it too
  setShare(fn) { shareFn = fn; },
  async play(track, list) {
    if (current && track.id === current.id) return this.toggle();
    if (list?.length) { queue = list.slice(); index = queue.findIndex(t => t.id === track.id); if (index < 0) { queue.unshift(track); index = 0; } }
    else { queue = [track]; index = 0; }
    await load(track);
  },
  toggle() { if (!current) return; audio.paused ? audio.play().catch(() => {}) : audio.pause(); },
  pause() { audio.pause(); },
  next() { if (index < queue.length - 1) { index++; load(queue[index]); } else { audio.pause(); audio.currentTime = 0; } },
  prev() {
    if (audio.currentTime > 4 || index <= 0) { audio.currentTime = 0; return; }
    index--; load(queue[index]);
  },
  seek(f) { if (audio.duration) audio.currentTime = Math.max(0, Math.min(1, f)) * audio.duration; },
  stop() { audio.pause(); audio.removeAttribute('src'); audio.load(); current = null; queue = []; index = -1; drawMini(); emit('change'); },
};

async function load(t) {
  current = t;
  if (objUrl) { URL.revokeObjectURL(objUrl); objUrl = null; }
  try {
    if (t.audio instanceof Blob) { objUrl = URL.createObjectURL(t.audio); audio.src = objUrl; }
    else {
      if (t.audioPath) t.url = await mediaUrl(t.audioPath);   // signed links expire, sign again
      if (t.id.startsWith('dz:')) {                           // Deezer preview links expire too
        try { const fresh = await deezerTrack(t.id.slice(3)); if (fresh?.preview) t.url = fresh.preview; } catch {}
      }
      audio.src = t.url;
    }
    if (t !== current) return;
    await audio.play().catch(() => {});
  } catch { toast('Could not play this song', 'error'); }
  drawMini(); emit('change'); mediaSession();
}

function deezerTrack(id) {
  return new Promise((resolve, reject) => {
    const cb = '__dzp' + Math.random().toString(36).slice(2);
    const s = document.createElement('script');
    const done = () => { delete window[cb]; s.remove(); };
    window[cb] = (d) => { done(); resolve(d); };
    s.onerror = () => { done(); reject(new Error('offline')); };
    s.src = `https://api.deezer.com/track/${id}?output=jsonp&callback=${cb}`;
    document.head.append(s);
    setTimeout(() => { if (window[cb]) { done(); reject(new Error('timeout')); } }, 8000);
  });
}

audio.addEventListener('play', () => { drawMini(); emit('state'); });
audio.addEventListener('pause', () => { drawMini(); emit('state'); });
audio.addEventListener('ended', () => player.next());
audio.addEventListener('error', () => { if (current && audio.getAttribute('src')) toast('Could not play this song', 'error'); });
audio.addEventListener('timeupdate', () => {
  const p = player.progress;
  mini?.style.setProperty('--p', p.toFixed(4));
  window.dispatchEvent(new CustomEvent('lumen-player-time', { detail: { id: current?.id, p, t: audio.currentTime, d: audio.duration || 0 } }));
});

// Covers can be a blob (downloads), a signed storage path (Lumen songs) or a plain URL
async function coverUrl(t) {
  if (t.coverBlob instanceof Blob) return URL.createObjectURL(t.coverBlob);
  if (t.coverPath) return mediaUrl(t.coverPath);
  return t.cover || '';
}

function mediaSession() {
  if (!('mediaSession' in navigator) || !current) return;
  coverUrl(current).then(src => {
    try {
      navigator.mediaSession.metadata = new MediaMetadata({ title: current.title, artist: current.creator || '', album: 'Lumen', artwork: src ? [{ src, sizes: '512x512' }] : [] });
    } catch {}
  });
  const set = (a, f) => { try { navigator.mediaSession.setActionHandler(a, f); } catch {} };
  set('play', () => player.toggle()); set('pause', () => player.pause());
  set('nexttrack', () => player.next()); set('previoustrack', () => player.prev());
  set('seekto', (e) => { if (e.seekTime != null) audio.currentTime = e.seekTime; });
}

// ---------- mini player above the bottom bar ----------
function drawMini() {
  if (!current) { mini?.remove(); mini = null; document.body.classList.remove('has-mini'); return; }
  if (!mini) {
    mini = h('div', { class: 'gp-mini', role: 'region', 'aria-label': 'Now playing' });
    document.body.append(mini);
  }
  document.body.classList.add('has-mini');
  const img = h('img', { alt: '', referrerpolicy: 'no-referrer' });
  coverUrl(current).then(u => { img.src = u; });
  img.onerror = () => { img.style.visibility = 'hidden'; };
  mini.replaceChildren(
    h('button', { class: 'gp-open', 'aria-label': 'Open the player', onclick: openFull },
      h('span', { class: 'gp-cover' }, img),
      h('span', { class: 'gp-text' }, h('strong', {}, current.title), h('span', {}, (current.creator || '') + (current.preview ? ' · preview' : '')))),
    h('button', { class: 'gp-btn', 'aria-label': audio.paused ? 'Play' : 'Pause', onclick: () => player.toggle() }, icon(audio.paused ? 'play' : 'pause', 22)),
    h('button', { class: 'gp-btn', 'aria-label': 'Next song', onclick: () => player.next(), disabled: index >= queue.length - 1 }, icon('skipNext', 22)),
    h('button', { class: 'gp-btn gp-x', 'aria-label': 'Stop and close', onclick: () => player.stop() }, icon('x', 18)),
    h('i', { class: 'gp-bar' }));
}

// ---------- full player ----------
function openFull() {
  if (!current) return;
  const t = current;
  const img = h('img', { alt: '', referrerpolicy: 'no-referrer' });
  coverUrl(t).then(u => { img.src = u; });
  const range = h('input', { type: 'range', min: 0, max: 1000, value: Math.round(player.progress * 1000), class: 'gp-seek', 'aria-label': 'Position in the song' });
  const cur = h('span', {}, mmss(audio.currentTime)), dur = h('span', {}, mmss(audio.duration));
  const playBtn = h('button', { class: 'gp-big', 'aria-label': 'Play or pause', onclick: () => player.toggle() }, icon(audio.paused ? 'play' : 'pause', 30));
  let dragging = false;
  range.oninput = () => { dragging = true; cur.textContent = mmss((range.value / 1000) * (audio.duration || 0)); };
  range.onchange = () => { player.seek(range.value / 1000); dragging = false; };
  const onTime = () => { if (!dragging) range.value = Math.round(player.progress * 1000); cur.textContent = mmss(audio.currentTime); dur.textContent = mmss(audio.duration); };
  const onState = (e) => {
    if (e.detail.type === 'change' && current?.id !== t.id) { m.close(); if (current) openFull(); return; }
    playBtn.replaceChildren(icon(audio.paused ? 'play' : 'pause', 30));
  };
  window.addEventListener('lumen-player-time', onTime);
  window.addEventListener('lumen-player', onState);
  const m = modal('', h('div', { class: 'gp-full' },
    h('div', { class: 'gp-art' }, img),
    h('div', { class: 'gp-meta' }, h('h2', {}, t.title), h('p', { class: 'muted' }, (t.creator || '') + (t.preview ? ' · 30 sec preview' : ''))),
    range, h('div', { class: 'gp-times muted small' }, cur, dur),
    h('div', { class: 'gp-ctrls' },
      h('button', { class: 'icon-btn', 'aria-label': 'Previous', onclick: () => player.prev() }, icon('skipPrev', 28)),
      playBtn,
      h('button', { class: 'icon-btn', 'aria-label': 'Next', onclick: () => player.next() }, icon('skipNext', 28))),
    shareFn ? h('button', { class: 'btn ghost block', onclick: () => shareFn(t) }, icon('send', 18), ' Share') : null), {
    onClose: () => { window.removeEventListener('lumen-player-time', onTime); window.removeEventListener('lumen-player', onState); },
  });
}
