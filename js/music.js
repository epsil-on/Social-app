// Music: search bar and the most popular artists right now (live charts from Deezer's public catalog).
import { h, icon, debounce } from './core.js';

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
  return h('div', { class: 'mu-artist', title: a.name },
    h('img', { src: a.picture_medium, alt: a.name, loading: 'lazy', referrerpolicy: 'no-referrer' }),
    h('span', {}, a.name));
}

export async function viewMusic(root, cleanups) {
  const input = h('input', { type: 'search', placeholder: 'Search', 'aria-label': 'Search artists', autocomplete: 'off', enterkeyhint: 'search' });
  const clearBtn = h('button', { class: 'mu-clear', 'aria-label': 'Clear search', hidden: true }, icon('x', 16));
  const bar = h('label', { class: 'mu-search' }, icon('search', 20), input, clearBtn);
  const results = h('div', { class: 'mu-results', hidden: true });
  const row = h('div', { class: 'mu-row' }, ...Array.from({ length: 6 }, () => h('div', { class: 'mu-artist skel' }, h('i'), h('b'))));
  const popular = h('section', { class: 'mu-popular' }, h('h3', { class: 'mu-title' }, 'Popular artists'), row);
  root.append(h('div', { class: 'music' }, bar, h('hr', { class: 'mu-line' }), results, popular, h('hr', { class: 'mu-line' })));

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
