// Music: search bar and the most popular artists right now (live charts from Deezer's public catalog).
import { h, icon, go, toast, debounce, compact } from './core.js';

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

export async function viewMusic(root, cleanups) {
  const input = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search artists', autocomplete: 'off', enterkeyhint: 'search' });
  const clearBtn = h('button', { class: 'mu-clear', 'aria-label': 'Clear search', hidden: true }, icon('x', 16));
  const bar = h('label', { class: 'mu-search' }, icon('search', 20), input, clearBtn);
  const results = h('div', { class: 'mu-results', hidden: true });
  const row = h('div', { class: 'mu-row' }, ...Array.from({ length: 6 }, () => h('div', { class: 'mu-artist skel' }, h('i'), h('b'))));
  const popular = h('section', { class: 'mu-popular', 'aria-label': 'Popular artists' }, row);
  const free = freeMusic(cleanups);
  root.append(h('div', { class: 'music' }, bar, h('hr', { class: 'mu-line' }), results, popular, h('hr', { class: 'mu-line' }), free));

  popularArtists().then(list => {
    row.replaceChildren(...(list.length ? list.map(artistCircle) : [h('p', { class: 'muted small' }, 'No artists to show right now.')]));
  }).catch(e => row.replaceChildren(h('p', { class: 'muted small' }, e.message + '. Try again in a moment.')));

  let seq = 0;
  const search = debounce(async () => {
    const q = input.value.trim();
    clearBtn.hidden = !q;
    if (!q) { results.hidden = true; popular.hidden = false; return; }
    const my = ++seq;
    results.hidden = false; popular.hidden = true;
    results.replaceChildren(h('div', { class: 'spinner' }));
    try {
      const r = await deezer('search/artist', { q, limit: 24 });
      if (my !== seq) return;
      const list = (r.data || []).filter(a => a.picture_medium);
      results.replaceChildren(list.length
        ? h('div', { class: 'mu-grid' }, ...list.map(artistCircle))
        : h('p', { class: 'muted center pad' }, `No artists found for "${q}"`));
    } catch (e) {
      if (my === seq) results.replaceChildren(h('p', { class: 'muted center pad' }, e.message));
    }
  }, 300);
  input.addEventListener('input', search);
  clearBtn.onclick = (e) => { e.preventDefault(); input.value = ''; search(); input.focus(); };
}

// ---------- artist page: audience and popular songs with 30-second previews ----------
const mmss = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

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

// ---------- free music: Creative Commons songs you can play and download ----------
// Only licenses that allow free download and reuse (public domain, CC0, CC BY, CC BY-SA).
const FREE_LICENSES = 'cc0,pdm,by,by-sa';
const LICENSE_NAMES = { cc0: 'Public domain (CC0)', pdm: 'Public domain', by: 'CC BY', 'by-sa': 'CC BY-SA' };
const GENRES = [['', 'For you'], ['pop', 'Pop'], ['hip hop', 'Hip hop'], ['lofi', 'Lo-fi'], ['electronic', 'Electronic'], ['rock', 'Rock'],
  ['acoustic', 'Acoustic'], ['jazz', 'Jazz'], ['chill', 'Chill'], ['ambient', 'Ambient'], ['classical', 'Classical'], ['piano', 'Piano'], ['reggae', 'Reggae']];

async function openverse(q, page) {
  const qs = new URLSearchParams({ category: 'music', license: FREE_LICENSES, page_size: '20', page: String(page), mature: 'false' });
  if (q) qs.set('q', q);
  const r = await fetch('https://api.openverse.org/v1/audio/?' + qs);
  if (r.status === 429) throw new Error('Too many requests right now. Try again in a minute');
  if (!r.ok) throw new Error('Could not load free music');
  return r.json();
}
const fileName = (t) => `${(t.creator || 'Unknown').replace(/[^\p{L}\p{N} ._-]/gu, '')} - ${(t.title || 'Song').replace(/[^\p{L}\p{N} ._-]/gu, '')}.mp3`.replace(/\s+/g, ' ').trim();

function freeMusic(cleanups) {
  let genre = '', page = 1, loading = false, done = false, seq = 0;
  let perArtist = new Map(), seenIds = new Set();
  const audio = new Audio(); audio.preload = 'none';
  let current = null;   // { t, row, btn }
  cleanups.push(() => { audio.pause(); audio.src = ''; });

  const chips = h('div', { class: 'mu-genres' });
  const list = h('div', { class: 'mu-tracks free' });
  const sentinel = h('div', { class: 'mu-sentinel' });
  const miniTitle = h('strong'), miniArtist = h('span', { class: 'muted small' });
  const miniBtn = h('button', { class: 'mu-play', 'aria-label': 'Pause' }, icon('pause', 18));
  const mini = h('div', { class: 'mu-mini', hidden: true }, h('div', { class: 'mu-mini-text' }, miniTitle, miniArtist), miniBtn, h('i', { class: 'mu-mini-bar' }));
  const drawChips = () => chips.replaceChildren(...GENRES.map(([q, label]) =>
    h('button', { class: 'cat-chip' + (genre === q ? ' on' : ''), onclick: () => { if (genre !== q) { genre = q; drawChips(); reset(); } } }, label)));

  const setIcon = (b, playing) => { b.replaceChildren(icon(playing ? 'pause' : 'play', 18)); b.setAttribute('aria-label', playing ? 'Pause' : 'Play'); };
  const sync = () => {
    const playing = !audio.paused;
    if (current) { setIcon(current.btn, playing); current.row.classList.toggle('playing', true); }
    setIcon(miniBtn, playing);
  };
  audio.addEventListener('play', sync); audio.addEventListener('pause', sync);
  audio.addEventListener('timeupdate', () => {
    if (!current || !audio.duration) return;
    const p = (audio.currentTime / audio.duration).toFixed(3);
    current.row.style.setProperty('--p', p); mini.style.setProperty('--p', p);
  });
  audio.addEventListener('ended', () => {
    // Keep the music going: play the next song in the list
    const next = current?.row.nextElementSibling?.querySelector('.mu-play');
    if (next) next.click(); else sync();
  });
  miniBtn.onclick = () => { audio.paused ? audio.play() : audio.pause(); };

  function play(t, row, btn) {
    if (current?.t.id === t.id) { audio.paused ? audio.play() : audio.pause(); return; }
    if (current) { current.row.classList.remove('playing'); setIcon(current.btn, false); }
    current = { t, row, btn };
    audio.src = t.url; audio.play().catch(() => toast('Could not play this song', 'error'));
    row.style.setProperty('--p', '0');
    miniTitle.textContent = t.title; miniArtist.textContent = t.creator || ''; mini.hidden = false;
  }

  async function download(t, btn) {
    btn.disabled = true; btn.classList.add('busy');
    try {
      const r = await fetch(t.url);
      if (!r.ok) throw new Error();
      const blob = await r.blob();
      const a = h('a', { href: URL.createObjectURL(blob), download: fileName(t) });
      document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      toast(`Downloaded. ${LICENSE_NAMES[t.license] || 'Creative Commons'}${t.license === 'cc0' || t.license === 'pdm' ? '' : ': credit ' + (t.creator || 'the artist') + ' if you share it'}`);
    } catch { toast('Download failed. Try again', 'error'); }
    btn.disabled = false; btn.classList.remove('busy');
  }

  function row(t) {
    const playBtn = h('button', { class: 'mu-play', 'aria-label': 'Play' }, icon('play', 18));
    const dlBtn = h('button', { class: 'mu-dl', 'aria-label': 'Download ' + t.title, title: 'Download' }, icon('download', 20));
    const dur = t.duration ? mmss(Math.round(t.duration / 1000)) : '';
    const r = h('div', { class: 'mu-track' },
      h('img', { src: t.thumbnail || '', alt: '', loading: 'lazy', referrerpolicy: 'no-referrer', onerror: (e) => { e.target.style.visibility = 'hidden'; } }),
      h('div', { class: 'mu-track-text' },
        h('strong', {}, t.title),
        h('span', { class: 'muted small' }, (t.creator || 'Unknown artist') + (dur ? ' · ' + dur : ''))),
      h('a', { class: 'mu-lic', href: t.license_url, target: '_blank', rel: 'noopener', title: 'License: ' + (LICENSE_NAMES[t.license] || t.license) }, t.license === 'cc0' || t.license === 'pdm' ? 'Free' : t.license.toUpperCase()),
      dlBtn, playBtn);
    playBtn.onclick = () => play(t, r, playBtn);
    dlBtn.onclick = () => download(t, dlBtn);
    return r;
  }

  async function more() {
    if (loading || done) return;
    loading = true;
    const my = seq;
    const spin = h('div', { class: 'spinner' }); list.append(spin);
    let again = false;
    try {
      const data = await openverse(genre, page);
      if (my !== seq) return;
      spin.remove();
      // Mix it up: at most two songs per artist in a list
      const items = (data.results || []).filter(t => {
        if (!t.url || !FREE_LICENSES.split(',').includes(t.license) || seenIds.has(t.id)) return false;
        const k = (t.creator || '').toLowerCase(); const n = perArtist.get(k) || 0;
        if (n >= 2) return false;
        perArtist.set(k, n + 1); seenIds.add(t.id); return true;
      });
      list.append(...items.map(row));
      page++;
      done = page > (data.page_count || 1) || !data.results?.length;
      if (!items.length && !done) again = true;
      if (!list.children.length) list.append(h('p', { class: 'muted center pad' }, 'No free songs found here yet.'));
    } catch (e) {
      spin.remove();
      if (my === seq) list.append(h('p', { class: 'muted center pad' }, e.message));
      done = true;
    } finally { loading = false; }
    if (again && my === seq) more();
  }
  function reset() { seq++; page = 1; done = false; loading = false; perArtist = new Map(); seenIds = new Set(); list.replaceChildren(); more(); }

  const io = new IntersectionObserver(e => { if (e[0].isIntersecting) more(); }, { rootMargin: '600px' });
  io.observe(sentinel);
  cleanups.push(() => io.disconnect());
  drawChips();
  more();
  return h('section', { class: 'mu-free' },
    h('h3', { class: 'mu-title' }, 'Free music'),
    h('p', { class: 'muted small mu-sub' }, 'Free to play and download. Released by the artists under Creative Commons or public domain.'),
    chips, list, sentinel, mini);
}
