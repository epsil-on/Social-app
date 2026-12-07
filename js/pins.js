// Home: a Pinterest-style board of ideas. Pins people post on Lumen are mixed with
// Creative Commons photos from Openverse, saved into boards, and searchable.
import { sb, state, h, icon, go, toast, fail, modal, sheet, confirmDialog, busy, debounce, avatar, uploadFile, mediaUrl, signUrls, timeAgo } from './core.js';
import { sendToChats } from './feed.js';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';
import { openStoryWith } from './create.js';

const TOPICS = [
  ['', 'For you'], ['fashion', 'Fashion'], ['home decor', 'Home decor'], ['food', 'Food'], ['travel', 'Travel'], ['art', 'Art'],
  ['nature', 'Nature'], ['architecture', 'Architecture'], ['beauty', 'Beauty'], ['cars', 'Cars'], ['photography', 'Photography'],
  ['wedding', 'Wedding'], ['diy', 'DIY'], ['fitness', 'Fitness'], ['animals', 'Animals'], ['aesthetic', 'Aesthetic'],
];
const FOR_YOU = ['aesthetic', 'interior design', 'street style', 'minimalist', 'sunset', 'architecture', 'food photography', 'travel',
  'flowers', 'cozy', 'ocean', 'mountains', 'vintage', 'city night', 'coffee', 'garden', 'fashion', 'art', 'cats', 'desert'];
const PASTELS = ['#efe7dd', '#e3ecef', '#ece3ee', '#e6eee3', '#f1e6e0', '#e2e6f0', '#eeeadf', '#e9e3e3'];
const pastel = (k) => PASTELS[[...k].reduce((n, c) => n + c.charCodeAt(0), 0) % PASTELS.length];
const LICENSES = { cc0: 'Public domain (CC0)', pdm: 'Public domain', by: 'CC BY', 'by-sa': 'CC BY-SA', 'by-nc': 'CC BY-NC', 'by-nd': 'CC BY-ND', 'by-nc-sa': 'CC BY-NC-SA', 'by-nc-nd': 'CC BY-NC-ND' };

// ---------- sources ----------
// Openverse's own thumbnail service often fails, so ask the hosting site for a smaller copy.
function smartThumb(url, width, w = 640) {
  if (!url) return '';
  const wm = url.match(/^https:\/\/upload\.wikimedia\.org\/wikipedia\/commons\/([0-9a-f])\/([0-9a-f]{2})\/([^/]+)$/i);
  if (wm) {
    if (width && width <= w) return url;
    const [, a, b, f] = wm;
    if (/\.svg$/i.test(f)) return `https://upload.wikimedia.org/wikipedia/commons/thumb/${a}/${b}/${f}/${w}px-${f}.png`;
    if (/\.tiff?$/i.test(f)) return `https://upload.wikimedia.org/wikipedia/commons/thumb/${a}/${b}/${f}/lossy-page1-${w}px-${f}.jpg`;
    return `https://upload.wikimedia.org/wikipedia/commons/thumb/${a}/${b}/${f}/${w}px-${f}`;
  }
  if (/staticflickr\.com\//.test(url) && !/_o\.\w+$/.test(url)) return url.replace(/(_[a-z])?\.(jpe?g|png)$/i, '_z.$2');
  return url;
}
const ovPin = (t) => ({ key: 'ov:' + t.id, title: t.title || '', creator: t.creator || '', image: smartThumb(t.url, t.width), full: t.url,
  w: t.width || 3, h: t.height || 4, license: t.license, licenseUrl: t.license_url, landing: t.foreign_landing_url, source: t.source });
// Openverse limits anonymous requests, so answers are remembered for a few hours.
const OV_CACHE_KEY = 'lumen.ovCache', OV_TTL = 6 * 3600 * 1000;
const ovMem = new Map();
function ovCacheGet(url) {
  if (ovMem.has(url)) return ovMem.get(url);
  try { const c = JSON.parse(localStorage.getItem(OV_CACHE_KEY) || '{}'); const e = c[url]; if (e && Date.now() - e.t < OV_TTL) { ovMem.set(url, e.d); return e.d; } } catch {}
  return null;
}
function ovCacheSet(url, d) {
  ovMem.set(url, d);
  try {
    const c = JSON.parse(localStorage.getItem(OV_CACHE_KEY) || '{}'); c[url] = { t: Date.now(), d };
    const keys = Object.keys(c).sort((a, b) => c[b].t - c[a].t).slice(0, 60);   // keep the newest 60 answers
    localStorage.setItem(OV_CACHE_KEY, JSON.stringify(Object.fromEntries(keys.map(k => [k, c[k]]))));
  } catch {}
}
async function ovGet(url) {
  const hit = ovCacheGet(url); if (hit) return hit;
  let r;
  try { r = await fetch(url); } catch { throw new Error('Inspiration is resting for a moment'); }   // refused requests come back without CORS
  if (r.status === 401 || r.status === 400) return null;
  if (!r.ok) throw new Error('Inspiration is resting for a moment');
  const d = await r.json(); ovCacheSet(url, d); return d;
}
async function openverseImages(q, page, pageSize = 20) {
  // Stock photo sites: posed, published-for-reuse photos with the Pinterest look
  const qs = new URLSearchParams({ q, page: String(page), page_size: String(pageSize), mature: 'false', size: 'medium,large', source: 'stocksnap,rawpixel' });
  const d = await ovGet('https://api.openverse.org/v1/images/?' + qs);
  if (!d) return { pins: [], done: true };
  return { pins: (d.results || []).filter(t => t.url && t.width && t.height).map(ovPin), done: page >= Math.min(d.page_count || 1, 12) };
}
const luPin = (p) => ({ key: 'lu:' + p.id, id: p.id, ownerId: p.owner_id, title: p.title || '', description: p.description || '', link: p.link,
  topic: p.topic, imagePath: p.image_path, w: p.width, h: p.height, color: p.color,
  creator: p.profiles?.full_name || p.profiles?.username || '', username: p.profiles?.username, avatar: p.profiles?.avatar_path, created_at: p.created_at });
const PIN_COLS = 'id,owner_id,image_path,width,height,color,title,description,link,topic,created_at,profiles!pins_owner_id_fkey(username,full_name,avatar_path)';
async function lumenPins({ before = null, q = '', topic = '', owner = null, limit = 12 } = {}) {
  let query = sb.from('pins').select(PIN_COLS).order('created_at', { ascending: false }).limit(limit);
  if (before) query = query.lt('created_at', before);
  if (owner) query = query.eq('owner_id', owner);
  if (topic) query = query.eq('topic', topic);
  if (q) { const w = q.replace(/[%,()]/g, ' ').trim(); query = query.or(`title.ilike.%${w}%,description.ilike.%${w}%,topic.ilike.%${w}%`); }
  const { data, error } = await query;
  if (error) throw error;
  await signUrls(data.flatMap(p => [p.image_path, p.profiles?.avatar_path]));
  return { pins: data.map(luPin), last: data.length ? data[data.length - 1].created_at : null, done: data.length < limit };
}
const pinSrc = async (p) => p.imagePath ? mediaUrl(p.imagePath) : p.image;

// ---------- hidden pins and saved state ----------
const HIDE_KEY = 'lumen.hiddenPins';
const hidden = new Set((() => { try { return JSON.parse(localStorage.getItem(HIDE_KEY) || '[]'); } catch { return []; } })());
function hidePin(key) { hidden.add(key); try { localStorage.setItem(HIDE_KEY, JSON.stringify([...hidden].slice(-2000))); } catch {} }
const savedKeys = new Map();   // pin key -> Set(board ids)
let savedLoad = null, savedFor = null;
function loadSaved() {
  if (savedFor !== state.me.id) { savedLoad = null; savedKeys.clear(); savedFor = state.me.id; }
  savedLoad = savedLoad || sb.from('board_pins').select('pin_key,board_id,boards!inner(owner_id)').eq('boards.owner_id', state.me.id).limit(10000)
    .then(({ data }) => { (data || []).forEach(r => { if (!savedKeys.has(r.pin_key)) savedKeys.set(r.pin_key, new Set()); savedKeys.get(r.pin_key).add(r.board_id); }); });
  return savedLoad;
}
const isSaved = (key) => (savedKeys.get(key)?.size || 0) > 0;
const snapshot = (p) => ({ key: p.key, title: p.title, creator: p.creator, w: p.w, h: p.h, color: p.color || null,
  ...(p.imagePath ? { imagePath: p.imagePath } : { image: p.image, full: p.full, license: p.license, licenseUrl: p.licenseUrl, landing: p.landing, source: p.source }) });

async function myBoards() {
  const { data, error } = await sb.from('boards').select('id,name,secret,created_at').eq('owner_id', state.me.id).order('created_at', { ascending: false });
  if (error) throw error;
  return data;
}
async function createBoard(name, secret = false) {
  const { data, error } = await sb.from('boards').insert({ name: name.trim(), secret }).select('id,name,secret').single();
  if (error) throw error.code === '23505' ? new Error('You already have a collection with that name') : error;
  return data;
}

// Board picker: tap a board to save, tap again to remove. Returns when closed.
async function saveToBoard(p, onChange) {
  await loadSaved();
  let boards;
  try { boards = await myBoards(); } catch (e) { return fail(e); }
  const list = h('div', { class: 'pb-list' });
  const name = h('input', { class: 'input grow', maxlength: 50, placeholder: 'New collection name' });
  const secret = h('input', { type: 'checkbox' });
  const createBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Create');
  const form = h('form', { class: 'pb-create' }, h('div', { class: 'row gap' }, name, createBtn), h('label', { class: 'pb-secret muted small' }, secret, icon('lock', 14), 'Keep this collection private'));
  const draw = () => list.replaceChildren(...(boards.length ? boards.map(b => {
    const on = savedKeys.get(p.key)?.has(b.id);
    return h('button', { class: 'pb-item' + (on ? ' on' : ''), onclick: () => toggle(b) },
      h('span', { class: 'pb-thumb' }, icon('bookmark', 18)), h('span', { class: 'grow' }, b.name, b.secret ? h('span', { class: 'muted' }, icon('lock', 12)) : null),
      h('span', { class: 'pb-state' }, icon(on ? 'check' : 'add', 16)));
  }) : [h('p', { class: 'muted small center' }, 'Create your first collection to keep this idea.')]));
  async function toggle(b) {
    const set = savedKeys.get(p.key) || new Set();
    if (set.has(b.id)) {
      const { error } = await sb.from('board_pins').delete().eq('board_id', b.id).eq('pin_key', p.key);
      if (error) return fail(error);
      set.delete(b.id); toast('Removed from ' + b.name);
    } else {
      const { error } = await sb.from('board_pins').insert({ board_id: b.id, pin_key: p.key, pin: snapshot(p) });
      if (error && error.code !== '23505') return fail(error);
      set.add(b.id); savedKeys.set(p.key, set); toast('Saved to ' + b.name);
    }
    draw(); onChange?.();
  }
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!name.value.trim()) return;
    busy(createBtn, true, '...');
    try { const b = await createBoard(name.value, secret.checked); boards.unshift(b); name.value = ''; secret.checked = false; await toggle(b); }
    catch (err) { fail(err); }
    busy(createBtn, false);
  };
  draw();
  modal('Save to a collection', [list, form]);
}

// The picture behind a pin, as a file (for stories and downloads)
async function pinBlob(p) {
  const urls = p.imagePath ? [await mediaUrl(p.imagePath)] : [p.full, p.image].filter(Boolean);
  for (const u of urls) {
    try { const r = await fetch(u); if (r.ok) { const b = await r.blob(); if (b.type.startsWith('image/')) return b; } } catch {}
  }
  // Some stock sites block other websites from reading their files: go through our relay
  const { data: { session } } = await sb.auth.getSession();
  for (const u of urls) {
    try {
      const r = await fetch(SUPABASE_URL + '/functions/v1/image-relay', { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session?.access_token, apikey: SUPABASE_KEY }, body: JSON.stringify({ url: u }) });
      if (r.ok) { const b = await r.blob(); if (b.type.startsWith('image/')) return b; }
    } catch {}
  }
  throw new Error('This picture cannot be saved right now');
}
const pinFileName = (p, type) => ((p.title || 'lumen-idea').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 60) || 'lumen-idea') + '.' + ((type || 'image/jpeg').split('/')[1] || 'jpg').replace('jpeg', 'jpg');
async function downloadPin(p) {
  toast('Downloading...');
  try {
    const b = await pinBlob(p);
    const a = h('a', { href: URL.createObjectURL(b), download: pinFileName(p, b.type) });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    toast(p.id ? 'Saved to your device' : 'Saved to your device. ' + (p.license === 'cc0' || p.license === 'pdm' ? 'Free to use.' : 'Credit ' + (p.creator || 'the photographer') + ' if you share it.'));
  } catch (e) { toast(e.message, 'error'); }
}
async function pinToStory(p) {
  toast('Preparing your story...');
  try { const b = await pinBlob(p); openStoryWith(new File([b], pinFileName(p, b.type), { type: b.type })); }
  catch (e) { toast(e.message, 'error'); }
}
function sharePin(p) {
  const link = location.origin + location.pathname + '#/pin/' + p.key;
  const acts = [
    { label: 'Send in a chat', run: () => sendToChats({ share: { kind: 'pin', ...snapshot(p) } }, 'this idea') },
    { label: 'Add to your story', run: () => pinToStory(p) },
    { label: 'Download picture', run: () => downloadPin(p) },
    { label: 'Copy link', run: async () => { try { await navigator.clipboard.writeText(link); toast('Link copied'); } catch { toast('Could not copy the link', 'error'); } } },
  ];
  if (navigator.share) acts.push({ label: 'Share to another app', run: () => navigator.share({ title: p.title || 'An idea on Lumen', url: link }).catch(() => {}) });
  sheet('Share', acts);
}

function pinMenu(p, card, onRemoved) {
  const mine = p.ownerId === state.me.id;
  const acts = [{ label: 'Save to a collection', run: () => saveToBoard(p) }, { label: 'Share', run: () => sharePin(p) }, { label: 'Download picture', run: () => downloadPin(p) }];
  if (mine) acts.push({ label: 'Delete pin', danger: true, run: async () => {
    if (!await confirmDialog('Delete this pin? It will be removed from every collection.', 'Delete')) return;
    const { error } = await sb.from('pins').delete().eq('id', p.id);
    if (error) return fail(error);
    sb.storage.from('media').remove([p.imagePath]);
    card?.remove(); onRemoved?.(); toast('Pin deleted');
  } });
  else {
    acts.push({ label: 'Hide this pin', run: () => { hidePin(p.key); card?.classList.add('gone'); setTimeout(() => card?.remove(), 250); toast('Hidden. You will not see it again'); } });
    if (p.id) acts.push({ label: 'Report', danger: true, run: () => reportPin(p, card) });
  }
  sheet(p.title || 'Pin', acts);
}
function reportPin(p, card) {
  const reasons = [['spam', 'Spam'], ['nudity', 'Nudity or sexual content'], ['violence', 'Violence'], ['hate', 'Hate speech'], ['not_theirs', 'Not their picture'], ['other', 'Something else']];
  const m = modal('Why are you reporting this pin?', h('div', { class: 'sheet' }, reasons.map(([k, label]) => h('button', { class: 'sheet-item', onclick: async () => {
    m.close();
    const { error } = await sb.from('pin_reports').insert({ pin_id: p.id, reason: k });
    if (error && error.code !== '23505') return fail(error);
    hidePin(p.key); card?.remove(); toast('Thanks for reporting. This pin is hidden for you.');
  } }, label))));
}

// ---------- masonry grid ----------
function masonry() {
  const cols = [h('div', { class: 'pm-col' }), h('div', { class: 'pm-col' })];
  const heights = [0, 0];
  const el = h('div', { class: 'pm-grid' }, ...cols);
  return {
    el,
    add(p, card) { const i = heights[0] <= heights[1] ? 0 : 1; cols[i].append(card); heights[i] += p.h / p.w + 0.06; },
    clear() { cols.forEach(c => c.replaceChildren()); heights[0] = heights[1] = 0; },
    count() { return cols[0].children.length + cols[1].children.length; },
  };
}

function pinCard(p) {
  const img = h('img', { alt: p.title || '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' });
  const media = h('button', { class: 'pin-img', style: `aspect-ratio:${p.w}/${p.h};--ph:${p.color || pastel(p.key)}`, 'aria-label': p.title || 'Open pin', onclick: () => go('#/pin/' + p.key) }, img,
    p.title ? h('span', { class: 'pin-cap' }, p.title) : null);
  img.onload = () => { img.classList.add('in'); media.classList.add('ready'); };
  img.onerror = () => { if (p.full && img.src !== p.full) img.src = p.full; else card.remove(); };
  pinSrc(p).then(u => { img.src = u || p.full || ''; });
  const saveBtn = h('button', { class: 'pin-save', onclick: (e) => { e.stopPropagation(); saveToBoard(p, paintSave); } });
  function paintSave() {
    const on = isSaved(p.key);
    saveBtn.classList.toggle('on', on);
    saveBtn.replaceChildren(icon('bookmark', 17));
    saveBtn.setAttribute('aria-label', on ? 'Saved. Change collections' : 'Save to a collection');
  }
  paintSave();
  const card = h('div', { class: 'pin' }, media, saveBtn,
    h('button', { class: 'pin-more', 'aria-label': 'More options', onclick: () => pinMenu(p, card) }, icon('more', 16)));
  loadSaved().then(paintSave).catch(() => {});
  card._paint = paintSave;
  return card;
}

// A feed that keeps loading as you scroll, mixing Lumen pins with Openverse ideas.
function pinFeed({ query = '', topic = '', cleanups }) {
  const grid = masonry();
  const sentinel = h('div', { class: 'mu-sentinel' });
  const status = h('div');
  let ovPage = 1, ovDone = false, luBefore = null, luDone = false, loading = false, paused = false, empties = 0, stopped = false;
  // For you: three themes "in hand"; each batch deals a few photos from each, and a theme is
  // fetched again only when its photos run out, so the feed stays mixed with few requests.
  let nextTheme = Math.floor(Math.random() * FOR_YOU.length), round = 1;
  const pools = [];
  async function refillPools() {
    const jobs = [];
    while (pools.length < 3) {
      const term = FOR_YOU[nextTheme % FOR_YOU.length]; const page = round;
      nextTheme++; if (nextTheme % FOR_YOU.length === 0) round++;
      const pool = { pins: [], done: false };
      pools.push(pool);
      jobs.push(openverseImages(term, page, 20).then(r => { pool.pins = r.pins; if (!r.pins.length) pool.done = true; }));
    }
    await Promise.all(jobs);
  }
  async function forYouBatch() {
    for (let i = pools.length - 1; i >= 0; i--) if (!pools[i].pins.length) pools.splice(i, 1);
    if (round > 12) return { pins: [], done: true };
    await refillPools();
    const out = [];
    for (let k = 0; k < 4; k++) pools.forEach(pl => { const p = pl.pins.shift(); if (p) out.push(p); });
    return { pins: out, done: false };
  }
  const seen = new Set();
  async function more() {
    if (loading || stopped || paused || (ovDone && luDone)) return;
    loading = true; status.replaceChildren(h('div', { class: 'spinner' }));
    const forYou = !query && !topic;
    const [ov, lu] = await Promise.allSettled([
      ovDone ? Promise.resolve({ pins: [], done: true }) : forYou ? forYouBatch() : openverseImages(query || topic, ovPage),
      luDone ? Promise.resolve({ pins: [], done: true }) : lumenPins({ before: luBefore, q: query, topic: query ? '' : topic, limit: 8 }),
    ]);
    if (stopped) return;
    loading = false;
    status.replaceChildren();
    const b = lu.status === 'fulfilled' ? lu.value : { pins: [], done: true, last: luBefore };
    luBefore = b.last || luBefore; luDone = b.done;
    let ideas = [];
    if (ov.status === 'fulfilled') { ideas = ov.value.pins; ovPage++; ovDone = ov.value.done; }
    const out = [];
    for (const p of b.pins) { out.push(p); out.push(...ideas.splice(0, 3)); }
    out.push(...ideas);
    let added = 0;
    for (const p of out) {
      if (seen.has(p.key) || hidden.has(p.key)) continue;
      seen.add(p.key); grid.add(p, pinCard(p)); added++;
    }
    if (ov.status === 'rejected') {   // stop asking until the person taps Try again
      paused = true;
      status.replaceChildren(h('div', { class: 'pn-retry' }, h('p', { class: 'muted small' }, ov.reason.message + '.'),
        h('button', { class: 'btn ghost', onclick: () => { paused = false; more(); } }, 'Try again')));
      return;
    }
    empties = added ? 0 : empties + 1;
    if (empties >= 3) ovDone = true;
    if (!grid.count() && ovDone && luDone) status.replaceChildren(h('p', { class: 'muted center pad' }, query ? `Nothing found for "${query}"` : 'Nothing here yet.'));
  }
  const io = new IntersectionObserver(e => { if (e[0].isIntersecting) more(); }, { rootMargin: '900px' });
  io.observe(sentinel);
  const stop = () => { stopped = true; io.disconnect(); };
  cleanups.push(stop);
  return { el: h('div', {}, grid.el, status, sentinel), more, stop, grid };
}

// ---------- home ----------
export async function viewPins(root, cleanups) {
  let tab = 'explore', topic = '', feed = null;
  const input = h('input', { type: 'search', placeholder: 'Search inspiration', 'aria-label': 'Search inspiration', autocomplete: 'off', enterkeyhint: 'search' });
  const clearBtn = h('button', { class: 'mu-clear', 'aria-label': 'Clear search', hidden: true }, icon('x', 16));
  const bar = h('label', { class: 'mu-search pn-search' }, icon('search', 20), input, clearBtn);
  const tabs = h('div', { class: 'pn-tabs', role: 'tablist' });
  const chips = h('div', { class: 'mu-genres pn-topics' });
  const body = h('div', { class: 'pn-body' });
  const fab = h('button', { class: 'pn-fab', 'aria-label': 'Create a pin', title: 'Create a pin', onclick: () => go('#/pin/new') }, icon('add', 28));
  root.append(h('div', { class: 'pn' }, bar, tabs, chips, body), fab);

  const drawTabs = () => tabs.replaceChildren(...[['explore', 'Discover'], ['saved', 'Collections']].map(([k, label]) =>
    h('button', { class: 'pn-tab' + (tab === k ? ' on' : ''), role: 'tab', 'aria-selected': String(tab === k), onclick: () => { if (tab !== k) { tab = k; render(); } } }, label)));
  const drawChips = () => chips.replaceChildren(...TOPICS.map(([q, label]) =>
    h('button', { class: 'cat-chip' + (topic === q ? ' on' : ''), onclick: () => { if (topic !== q) { topic = q; drawChips(); render(); } } }, label)));

  function render() {
    feed?.stop(); feed = null;
    drawTabs();
    const q = input.value.trim();
    clearBtn.hidden = !q;
    chips.hidden = tab !== 'explore' || !!q;
    tabs.hidden = !!q;
    if (tab === 'saved' && !q) { body.replaceChildren(boardsView()); return; }
    feed = pinFeed({ query: q, topic: q ? '' : topic, cleanups });
    body.replaceChildren(feed.el);
    feed.more();
  }
  input.addEventListener('input', debounce(render, 400));
  clearBtn.onclick = (e) => { e.preventDefault(); input.value = ''; render(); input.focus(); };
  // The fab steps aside while scrolling
  let idle = null;
  const onScroll = () => { fab.classList.add('away'); clearTimeout(idle); idle = setTimeout(() => fab.classList.remove('away'), 350); };
  window.addEventListener('scroll', onScroll, { passive: true, capture: true });
  cleanups.push(() => { window.removeEventListener('scroll', onScroll, { capture: true }); clearTimeout(idle); });
  drawChips();
  render();
}

// Your boards, as collages
function boardsView() {
  const wrap = h('div', { class: 'bd-grid' }, h('div', { class: 'spinner' }));
  (async () => {
    const { data: boards, error } = await sb.from('boards').select('id,name,secret,created_at,board_pins(pin,created_at)')
      .eq('owner_id', state.me.id).order('created_at', { ascending: false }).order('created_at', { referencedTable: 'board_pins', ascending: false }).limit(4, { referencedTable: 'board_pins' });
    if (error) { wrap.replaceChildren(); return fail(error); }
    const counts = await Promise.all(boards.map(b => sb.from('board_pins').select('pin_key', { count: 'exact', head: true }).eq('board_id', b.id).then(r => r.count || 0)));
    const mineQ = await sb.from('pins').select('id', { count: 'exact', head: true }).eq('owner_id', state.me.id);
    await signUrls(boards.flatMap(b => (b.board_pins || []).map(x => x.pin.imagePath).filter(Boolean)));
    const newCard = h('button', { class: 'bd-card bd-new', onclick: async () => {
      const name = h('input', { class: 'input', maxlength: 50, placeholder: 'Collection name, like "Dream kitchen"' });
      const secret = h('input', { type: 'checkbox' });
      const ok = h('button', { class: 'btn primary block', type: 'submit' }, 'Create collection');
      const m = modal('New collection', h('form', { class: 'stack', onsubmit: async (e) => {
        e.preventDefault(); if (!name.value.trim()) return;
        busy(ok, true);
        try { const b = await createBoard(name.value, secret.checked); m.close(); go('#/board/' + b.id); } catch (err) { busy(ok, false); fail(err); }
      } }, name, h('label', { class: 'pb-secret muted small' }, secret, icon('lock', 14), 'Keep this collection private'), ok));
      setTimeout(() => name.focus(), 50);
    } }, h('span', { class: 'bd-collage bd-plus' }, icon('add', 34)), h('strong', {}, 'New collection'), h('span', { class: 'muted small' }, 'Group your ideas'));
    const yourPins = h('button', { class: 'bd-card', onclick: () => go('#/board/mine') },
      h('span', { class: 'bd-collage bd-plus' }, icon('image', 30)), h('strong', {}, 'Your pins'), h('span', { class: 'muted small' }, `${mineQ.count || 0} pin${mineQ.count === 1 ? '' : 's'}`));
    const cards = await Promise.all(boards.map(async (b, i) => {
      const pics = (b.board_pins || []).slice(0, 3);
      const srcs = await Promise.all(pics.map(x => pinSrc(x.pin)));
      return h('button', { class: 'bd-card', onclick: () => go('#/board/' + b.id) },
        h('span', { class: 'bd-collage n' + srcs.length }, ...srcs.map(u => h('img', { src: u, alt: '', loading: 'lazy', referrerpolicy: 'no-referrer' }))),
        h('strong', {}, b.name, b.secret ? h('span', { class: 'bd-lock' }, icon('lock', 13)) : null),
        h('span', { class: 'muted small' }, `${counts[i]} pin${counts[i] === 1 ? '' : 's'}`));
    }));
    wrap.replaceChildren(newCard, yourPins, ...cards);
  })();
  return wrap;
}

// ---------- one pin ----------
export async function viewPin(root, cleanups, key) {
  const body = h('div', { class: 'pd' }, h('div', { class: 'spinner' }));
  root.append(body);
  let p;
  try {
    if (key.startsWith('lu:')) {
      const { data, error } = await sb.from('pins').select(PIN_COLS).eq('id', key.slice(3)).maybeSingle();
      if (error) throw error;
      if (!data) throw new Error('This pin is not available');
      await signUrls([data.image_path, data.profiles?.avatar_path]);
      p = luPin(data);
    } else {
      const d = await ovGet(`https://api.openverse.org/v1/images/${encodeURIComponent(key.slice(3))}/`);
      if (!d) throw new Error('This pin is not available');
      p = ovPin(d);
    }
  } catch (e) { body.replaceChildren(h('p', { class: 'muted center pad' }, e.message)); return; }
  await loadSaved().catch(() => {});

  const img = h('img', { alt: p.title || '', referrerpolicy: 'no-referrer' });
  img.onload = () => img.classList.add('in');
  pinSrc(p).then(u => { img.src = p.full || u; img.onerror = () => { if (img.src !== u) img.src = u; }; });
  const saveBtn = h('button', { class: 'pd-save' });
  const paint = () => { const on = isSaved(p.key); saveBtn.classList.toggle('on', on); saveBtn.replaceChildren(icon(on ? 'check' : 'bookmark', 17), on ? 'Saved' : 'Save'); };
  saveBtn.onclick = () => saveToBoard(p, paint);
  paint();
  const credit = p.id
    ? h('a', { class: 'pd-who', href: '#/u/' + p.username }, avatar(p.avatar, 40), h('span', {}, h('strong', {}, p.creator), h('span', { class: 'muted small' }, timeAgo(p.created_at))))
    : h('div', { class: 'pd-who' }, h('span', { class: 'pd-src' }, icon('image', 20)), h('span', {},
        h('strong', {}, p.creator || 'Unknown photographer'),
        h('span', { class: 'muted small' }, (LICENSES[p.license] || 'Creative Commons') + ' · from ' + (p.source || 'the web'))));
  const like = h('div', {});
  body.replaceChildren(...[
    h('div', { class: 'pd-media', style: `aspect-ratio:${p.w}/${p.h};background:${p.color || pastel(p.key)}` }, img,
      h('button', { class: 'pd-back', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/') }, icon('back', 24))),
    h('div', { class: 'pd-actions' },
      h('button', { class: 'icon-btn', 'aria-label': 'Share', onclick: () => sharePin(p) }, icon('send', 24)),
      h('button', { class: 'icon-btn', 'aria-label': 'Download picture', onclick: () => downloadPin(p) }, icon('download', 24)),
      h('button', { class: 'icon-btn', 'aria-label': 'More options', onclick: () => pinMenu(p, null, () => go('#/')) }, icon('more', 24)),
      h('span', { class: 'grow' }),
      p.link ? h('a', { class: 'pd-visit', href: p.link, target: '_blank', rel: 'noopener nofollow' }, 'Visit') : null,
      !p.id && p.landing ? h('a', { class: 'pd-visit', href: p.landing, target: '_blank', rel: 'noopener nofollow' }, 'Source') : null,
      saveBtn),
    p.title ? h('h1', { class: 'pd-title' }, p.title) : null,
    p.description ? h('p', { class: 'pd-desc' }, p.description) : null,
    credit,
    !p.id && p.licenseUrl ? h('a', { class: 'muted small pd-lic', href: p.licenseUrl, target: '_blank', rel: 'noopener' }, 'View license') : null,
    h('h3', { class: 'pd-more' }, 'More like this'), like].filter(Boolean));

  // More like this: related pictures, plus Lumen pins on the same topic
  const grid = masonry(); like.append(grid.el);
  const seen = new Set([p.key]);
  const add = (list) => list.forEach(x => { if (!seen.has(x.key) && !hidden.has(x.key)) { seen.add(x.key); grid.add(x, pinCard(x)); } });
  if (p.id) {
    const [mine, ideas] = await Promise.allSettled([lumenPins({ topic: p.topic || '', limit: 10 }), openverseImages(p.topic || p.title || 'aesthetic', 1)]);
    if (mine.status === 'fulfilled') add(mine.value.pins);
    if (ideas.status === 'fulfilled') add(ideas.value.pins);
  } else {
    try {
      const r = await ovGet(`https://api.openverse.org/v1/images/${encodeURIComponent(key.slice(3))}/related/`) || {};
      add((r.results || []).filter(t => t.url && t.width && t.height).map(ovPin));
      if (p.title) { const s = await openverseImages(p.title.split(/\s+/).slice(0, 3).join(' '), 1); add(s.pins); }
    } catch {}
  }
  if (!grid.count()) like.append(h('p', { class: 'muted small' }, 'Nothing similar yet.'));
}

// ---------- a board ----------
export async function viewBoard(root, cleanups, id) {
  const head = h('div', { class: 'bd-head' });
  const grid = masonry();
  const status = h('div', {}, h('div', { class: 'spinner' }));
  root.append(h('header', { class: 'page-head mu-head' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/') }, icon('back', 26)), h('span', { class: 'grow' })), head, h('div', { class: 'pn' }, grid.el, status));
  await loadSaved().catch(() => {});
  if (id === 'mine') {
    head.replaceChildren(h('h1', {}, 'Your pins'), h('p', { class: 'muted small' }, 'Pins you created'));
    let before = null, done = false, loading = false;
    const sentinel = h('div', { class: 'mu-sentinel' }); status.after(sentinel);
    const more = async () => {
      if (loading || done) return; loading = true;
      try {
        const r = await lumenPins({ owner: state.me.id, before, limit: 20 });
        before = r.last; done = r.done; r.pins.forEach(p => grid.add(p, pinCard(p)));
      } catch (e) { fail(e); done = true; }
      status.replaceChildren(); loading = false;
      if (!grid.count()) status.replaceChildren(h('div', { class: 'pick-empty' }, icon('image', 38), h('strong', {}, 'No pins yet'),
        h('button', { class: 'btn primary', onclick: () => go('#/pin/new') }, 'Create a pin')));
    };
    const io = new IntersectionObserver(e => { if (e[0].isIntersecting) more(); }, { rootMargin: '700px' });
    io.observe(sentinel); cleanups.push(() => io.disconnect());
    more();
    return;
  }
  const [{ data: b, error }, { data: items, error: e2 }] = await Promise.all([
    sb.from('boards').select('*,profiles!boards_owner_id_fkey(username)').eq('id', id).maybeSingle(),
    sb.from('board_pins').select('pin_key,pin,created_at').eq('board_id', id).order('created_at', { ascending: false }).limit(1000),
  ]);
  if (error || e2) { status.replaceChildren(); return fail(error || e2); }
  if (!b) { status.replaceChildren(h('p', { class: 'muted center pad' }, 'This collection is not available.')); return; }
  const mine = b.owner_id === state.me.id;
  await signUrls(items.map(x => x.pin.imagePath).filter(Boolean));
  const countEl = h('span', { class: 'muted small' });
  const setCount = () => { const n = grid.count(); countEl.textContent = `${n} pin${n === 1 ? '' : 's'}`; };
  head.replaceChildren(...[
    h('h1', {}, b.name, b.secret ? h('span', { class: 'bd-lock' }, icon('lock', 18)) : null),
    b.description ? h('p', { class: 'muted' }, b.description) : null,
    h('div', { class: 'row gap-s bd-sub' }, mine ? null : h('a', { href: '#/u/' + b.profiles?.username, class: 'small strong' }, '@' + b.profiles?.username), countEl,
      mine ? h('button', { class: 'icon-btn', 'aria-label': 'Collection settings', onclick: () => editBoard(b) }, icon('more', 20)) : null)].filter(Boolean));
  items.forEach(x => {
    const p = { ...x.pin, key: x.pin_key };
    const card = pinCard(p);
    if (mine) {   // in your own board, the more menu removes it from this board
      card.querySelector('.pin-more').onclick = () => sheet(p.title || 'Pin', [
        { label: 'Open', run: () => go('#/pin/' + p.key) },
        { label: 'Remove from this collection', danger: true, run: async () => {
          const { error: er } = await sb.from('board_pins').delete().eq('board_id', b.id).eq('pin_key', p.key);
          if (er) return fail(er);
          savedKeys.get(p.key)?.delete(b.id); card.remove(); setCount();
        } }]);
    }
    grid.add(p, card);
  });
  setCount();
  status.replaceChildren(...(grid.count() ? [] : [h('div', { class: 'pick-empty' }, icon('bookmark', 38), h('strong', {}, 'No pins yet'),
    h('p', { class: 'muted small' }, 'Tap the bookmark on any idea to keep it here.'))]));

  function editBoard(b) {
    const name = h('input', { class: 'input', maxlength: 50, value: b.name });
    const desc = h('textarea', { rows: 2, maxlength: 300, placeholder: 'Description (optional)' }); desc.value = b.description || '';
    const secret = h('input', { type: 'checkbox', class: 'switch' }); secret.checked = b.secret;
    const save = h('button', { class: 'btn primary block', type: 'submit' }, 'Save');
    const del = h('button', { class: 'btn danger block', type: 'button' }, 'Delete collection');
    const m = modal('Edit collection', h('form', { class: 'stack', onsubmit: async (e) => {
      e.preventDefault(); busy(save, true);
      const { error: er } = await sb.from('boards').update({ name: name.value.trim(), description: desc.value.trim() || null, secret: secret.checked }).eq('id', b.id);
      busy(save, false);
      if (er) return fail(er.code === '23505' ? new Error('You already have a collection with that name') : er);
      m.close(); location.reload();
    } }, name, desc, h('label', { class: 'rs-row' }, h('span', { class: 'grow' }, h('strong', {}, 'Private collection'), h('div', { class: 'muted small' }, 'Only you can see it')), secret), save, del));
    del.onclick = async () => {
      m.close();
      if (!await confirmDialog(`Delete "${b.name}"? The ideas stay on Lumen, only this collection goes.`, 'Delete')) return;
      const { error: er } = await sb.from('boards').delete().eq('id', b.id);
      if (er) return fail(er);
      savedLoad = null; toast('Collection deleted'); go('#/');
    };
  }
}

// ---------- create a pin ----------
export function viewNewPin(root) {
  let file = null, dims = null, color = null;
  const preview = h('img', { alt: '', hidden: true });
  const fileIn = h('input', { type: 'file', accept: 'image/*', hidden: true });
  const pick = h('button', { class: 'np-pick', type: 'button', onclick: () => fileIn.click() }, preview,
    h('span', { class: 'np-hint' }, icon('image', 30), h('strong', {}, 'Choose a picture'), h('span', { class: 'muted small' }, 'JPG, PNG, WEBP or GIF')));
  const title = h('input', { class: 'input', maxlength: 100, placeholder: 'Add a title' });
  const desc = h('textarea', { rows: 3, maxlength: 500, placeholder: 'Tell everyone what your pin is about' });
  const link = h('input', { class: 'input', type: 'url', maxlength: 500, placeholder: 'Add a link (optional)' });
  let topic = '';
  const topics = h('div', { class: 'mu-genres np-topics' });
  const drawTopics = () => topics.replaceChildren(...TOPICS.slice(1).map(([q, label]) =>
    h('button', { type: 'button', class: 'cat-chip' + (topic === q ? ' on' : ''), onclick: () => { topic = topic === q ? '' : q; drawTopics(); } }, label)));
  drawTopics();
  const board = h('select', { class: 'input' }, h('option', { value: '' }, 'Add to a collection (optional)'));
  myBoards().then(bs => bs.forEach(b => board.append(h('option', { value: b.id }, b.name + (b.secret ? ' (private)' : ''))))).catch(() => {});
  const publish = h('button', { class: 'btn primary block', type: 'submit' }, 'Publish');
  const form = h('form', { class: 'np' }, pick, fileIn, title, desc, link, h('div', { class: 'np-label muted small' }, 'Topic'), topics, board, publish);
  root.append(h('header', { class: 'page-head mu-head' },
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/') }, icon('back', 26)),
    h('strong', { class: 'grow center' }, 'Create a pin'), h('span', { style: 'width:40px' })), h('div', { class: 'music' }, form));

  fileIn.onchange = () => {
    const f = fileIn.files[0]; if (!f) return;
    if (!f.type.startsWith('image/')) return toast('Choose a picture', 'error');
    file = f;
    const url = URL.createObjectURL(f);
    const probe = new Image();
    probe.onload = () => {
      dims = { w: probe.naturalWidth, h: probe.naturalHeight };
      try {   // average colour for the placeholder while the pin loads
        const c = document.createElement('canvas'); c.width = c.height = 8;
        const g = c.getContext('2d'); g.drawImage(probe, 0, 0, 8, 8);
        const d = g.getImageData(0, 0, 8, 8).data; let r = 0, gg = 0, bb = 0;
        for (let i = 0; i < d.length; i += 4) { r += d[i]; gg += d[i + 1]; bb += d[i + 2]; }
        const n = d.length / 4; color = '#' + [r, gg, bb].map(v => Math.round(v / n).toString(16).padStart(2, '0')).join('');
      } catch { color = null; }
      preview.src = url; preview.hidden = false; pick.classList.add('on');
      pick.style.aspectRatio = `${dims.w}/${dims.h}`;
    };
    probe.onerror = () => toast('Could not read this picture', 'error');
    probe.src = url;
  };
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!file || !dims) return toast('Choose a picture first', 'error');
    let l = link.value.trim();
    if (l && !/^https?:\/\//i.test(l)) l = 'https://' + l;
    busy(publish, true, 'Publishing...');
    let path = null;
    try {
      path = await uploadFile(file);
      const { data, error } = await sb.from('pins').insert({ image_path: path, width: dims.w, height: dims.h, color,
        title: title.value.trim() || null, description: desc.value.trim() || null, link: l || null, topic: topic || null }).select('id').single();
      if (error) throw error;
      if (board.value) {
        const p = { key: 'lu:' + data.id, title: title.value.trim(), creator: state.me.full_name || state.me.username, w: dims.w, h: dims.h, color, imagePath: path };
        await sb.from('board_pins').insert({ board_id: board.value, pin_key: p.key, pin: snapshot(p) });
        savedLoad = null;
      }
      toast('Your pin is live');
      go('#/pin/lu:' + data.id);
    } catch (err) {
      if (path) sb.storage.from('media').remove([path]);
      busy(publish, false); fail(err);
    }
  };
}

// Pins someone created, for the Pins tab on their profile
export function userPins(userId, cleanups) {
  const grid = masonry();
  const status = h('div', {}, h('div', { class: 'spinner' }));
  const sentinel = h('div', { class: 'mu-sentinel' });
  let before = null, done = false, loading = false;
  const more = async () => {
    if (loading || done) return; loading = true;
    try {
      const r = await lumenPins({ owner: userId, before, limit: 20 });
      before = r.last; done = r.done; r.pins.forEach(p => grid.add(p, pinCard(p)));
    } catch (e) { done = true; fail(e); }
    loading = false; status.replaceChildren();
    if (!grid.count()) status.replaceChildren(h('div', { class: 'pick-empty' }, icon('image', 36),
      h('strong', {}, userId === state.me.id ? 'Share your first idea' : 'No pins yet'),
      userId === state.me.id ? h('button', { class: 'btn primary', onclick: () => go('#/pin/new') }, 'Create a pin') : h('p', { class: 'muted small' }, 'Pins they create will show here.')));
  };
  const io = new IntersectionObserver(e => { if (e[0].isIntersecting) more(); }, { rootMargin: '700px' });
  io.observe(sentinel); cleanups.push(() => io.disconnect());
  more();
  return { el: h('div', { class: 'pf-pins' }, grid.el, status, sentinel), stop: () => io.disconnect() };
}
// A shared pin inside a chat
export function pinShareCard(s) {
  const img = h('img', { alt: s.title || '', loading: 'lazy', referrerpolicy: 'no-referrer' });
  (s.imagePath ? mediaUrl(s.imagePath) : Promise.resolve(s.image)).then(u => { img.src = u || ''; });
  img.onerror = () => { if (s.full && img.src !== s.full) img.src = s.full; };
  return h('button', { class: 'share-card pin-share', onclick: () => go('#/pin/' + s.key) },
    h('span', { class: 'sc-img', style: `aspect-ratio:${s.w || 3}/${s.h || 4}` }, img),
    h('span', { class: 'sc-text' }, h('strong', {}, s.title || 'An idea'), h('span', { class: 'muted small' }, s.creator ? 'by ' + s.creator : 'Idea on Lumen')));
}
