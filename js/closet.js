// Closet: today's pick, wardrobe grid, adding items by camera or gallery.
import { sb, state, h, icon, go, toast, fail, modal, confirmDialog, sheet, busy, signUrls, uploadFile, kindOf } from './core.js';
import { openCamera, filteredPhoto } from './create.js';

export const CATEGORIES = [
  ['top', 'Shirts & tops'], ['bottom', 'Pants & bottoms'], ['dress', 'Dresses'], ['outerwear', 'Coats & jackets'],
  ['shoes', 'Shoes'], ['accessory', 'Accessories'], ['bag', 'Bags'], ['sport', 'Sport'],
];
const catLabel = (k) => (CATEGORIES.find(c => c[0] === k) || [k, k])[1];

async function loadItems() {
  const { data, error } = await sb.from('closet_items').select('*').eq('owner_id', state.me.id).order('created_at', { ascending: false });
  if (error) { fail(error); return []; }
  await signUrls(data.map(i => i.image_path));
  return data;
}

// Same suggestions all day, new ones each day: seeded by the date
function seeded(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; }; }
function makeOutfit(items, rnd) {
  const pickOne = (cats) => { const list = items.filter(i => cats.includes(i.category)); return list.length ? list[Math.floor(rnd() * list.length)] : null; };
  const tops = items.filter(i => i.category === 'top').length, dresses = items.filter(i => i.category === 'dress').length;
  const useDress = dresses && (!tops || rnd() < dresses / (dresses + tops));
  const outfit = useDress ? [pickOne(['dress'])] : [pickOne(['top']), pickOne(['bottom'])];
  if (rnd() < 0.6) outfit.push(pickOne(['outerwear']));
  outfit.push(pickOne(['shoes']), pickOne(['accessory', 'bag']));
  return outfit.filter(Boolean);
}
function suggestions(items, count = 6) {
  const d = new Date();
  const base = d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate();
  const seen = new Set(), out = [];
  for (let k = 0; k < count * 4 && out.length < count; k++) {
    const o = makeOutfit(items, seeded(base * 31 + k * 7919 + state.me.id.charCodeAt(0)));
    if (!o.some(i => ['top', 'dress', 'bottom'].includes(i.category))) continue;
    const key = o.map(i => i.id).sort().join(',');
    if (seen.has(key)) continue;
    seen.add(key); out.push(o);
  }
  return out;
}
// Garment photos are shrunk on the phone (the image model takes references under 512 px)
function smallRef(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      const k = Math.min(1, 500 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
      const x = c.getContext('2d'); x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height); x.drawImage(img, 0, 0, c.width, c.height);
      try { resolve(c.toDataURL('image/jpeg', 0.85)); } catch { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}
// which pieces go in as photos (the model takes 4); the rest are described in words
const REF_ORDER = ['dress', 'top', 'bottom', 'outerwear', 'shoes', 'bag', 'accessory', 'sport'];
const lookKey = (o) => o.items.map(i => i.id).sort().join(',');

// Bars under the circles: All shows the chosen outfit, the rest show clothes of that type
const BARS = [['all', 'All'], ['shoes', 'Shoes', ['shoes']], ['shirts', 'Shirts', ['top']], ['pants', 'Pants', ['bottom']],
  ['accessories', 'Accessories', ['accessory', 'bag']], ['dresses', 'Dresses', ['dress']]];

export async function viewCloset(root) {
  const circles = h('div', { class: 'sugg-row' });
  const status = h('div', { class: 'ai-status-wrap' });
  const stylistBtn = h('div', { class: 'ai-setup-wrap' });
  const refreshBtn = h('button', { class: 'icon-btn', 'aria-label': 'New ideas', title: 'New ideas', hidden: true }, icon('refresh', 22));
  const bars = h('div', { class: 'closet-cats' });
  const card = h('div', { class: 'pick-card' }, h('div', { class: 'spinner' }));
  root.append(
    h('header', { class: 'page-head closet-head' },
      h('button', { class: 'icon-btn', 'aria-label': 'Style profile', title: 'Style profile', onclick: () => go('#/closet/profile') }, icon('dotsV', 24)),
      h('strong', { class: 'grow center' }, 'Closet'),
      refreshBtn),
    h('div', { class: 'closet-page' },
      h('h2', { class: 'todays-pick' }, "Today's pick"),
      h('p', { class: 'muted small center' }, new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })),
      circles, status, stylistBtn, bars, card,
      h('div', { class: 'closet-bars' },
        h('button', { class: 'closet-bar', onclick: () => go('#/closet/all') }, icon('hanger', 22), 'Closet'),
        h('button', { class: 'closet-bar primary', onclick: addItemChoice }, icon('add', 22), 'Add item'))));

  const [items, { data: sp }] = await Promise.all([loadItems(), sb.from('style_profiles').select('user_id').eq('user_id', state.me.id).maybeSingle()]);
  let outfits = [], ai = false, sel = 0, bar = 'all';
  const looks = new Map();   // outfit key -> { state: 'loading' | 'ready' | 'error', url, message, code }
  const get = await signUrls(items.map(i => i.image_path));
  const byId = new Map(items.map(i => [i.id, i]));
  const hasWearable = items.some(i => ['top', 'bottom', 'dress'].includes(i.category));
  const localDay = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

  async function askStylist(force = false) {
    status.replaceChildren(h('div', { class: 'ai-status working' }, h('span', { class: 'ai-dot' }), force ? 'Your stylist is thinking of new ideas...' : 'Your stylist is picking today\'s outfits...'));
    refreshBtn.disabled = true;
    const { data, error } = await sb.functions.invoke('stylist', { body: { day: localDay(), force } });
    refreshBtn.disabled = false;
    let res = data;
    if (error) res = await error.context?.json?.().catch(() => null) || { error: 'failed', message: error.message };
    if (res?.outfits?.length) {
      outfits = res.outfits.map(o => ({ title: o.title, why: o.why, items: o.item_ids.map(id => byId.get(id)).filter(Boolean) })).filter(o => o.items.length);
      ai = true; sel = 0; bar = 'all';
      status.replaceChildren(h('div', { class: 'ai-status' }, icon('star', 14), 'Picked by your AI stylist'));
      refreshBtn.hidden = false;
      draw();
      return;
    }
    // Stylist unavailable: keep the simple daily mix and say why
    status.replaceChildren(h('div', { class: 'ai-status muted' }, res?.message || 'The AI stylist is not available right now.'));
    if (res?.error === 'limit') refreshBtn.hidden = true;
  }
  refreshBtn.onclick = () => askStylist(true);

  outfits = suggestions(items).map(o => ({ title: null, why: null, items: o }));
  stylistBtn.replaceChildren(h('button', { class: 'ai-setup', onclick: () => go('#/closet/stylist') }, h('span', { class: 'ai-badge' }, icon('star', 18)),
    h('span', { class: 'ai-text' }, h('strong', {}, 'Meet your AI stylist'), h('span', { class: 'small' }, sp ? 'Ask what to wear, get outfit ideas from your closet' : 'Chat about your style, then fill in your style profile')), icon('back', 16, 'flip')));
  if (sp && hasWearable) askStylist(false);

  function drawCircles() {
    if (!outfits.length) {
      circles.replaceChildren(...Array.from({ length: 6 }, () => h('div', { class: 'sugg empty' }, icon('shirtHanger', 28))));
      return;
    }
    circles.replaceChildren(...outfits.map((oo, k) => {
      const o = oo.items;
      const main = o.find(i => ['dress', 'top'].includes(i.category)) || o[0];
      const second = o.find(i => i !== main && ['bottom', 'shoes', 'outerwear'].includes(i.category));
      return h('button', { class: 'sugg' + (k === sel ? ' on' : ''), 'aria-label': 'Outfit ' + (k + 1), onclick: () => { sel = k; bar = 'all'; draw(); makeLook(oo); } },
        h('img', { src: get(main.image_path), alt: '' }),
        second ? h('img', { class: 'sugg-2', src: get(second.image_path), alt: '' }) : null);
    }));
  }
  function drawBars() {
    bars.replaceChildren(...BARS.map(([k, label]) => h('button', { class: 'closet-cat' + (bar === k ? ' on' : ''), onclick: () => { bar = k; draw(); } }, label)));
  }
  function drawCard() {
    if (bar === 'all') {
      const chosen = outfits[sel];
      const outfit = chosen?.items;
      if (!outfit) {
        card.replaceChildren(h('div', { class: 'pick-empty' }, icon('hanger', 40),
          h('strong', {}, items.length ? 'Add shirts, pants or dresses' : 'Your closet is empty'),
          h('p', { class: 'muted small' }, items.length ? 'Outfit suggestions are built from your shirts, pants, dresses, shoes and accessories.'
            : 'Add photos of your clothes and you will get outfit suggestions here every day.')));
        return;
      }
      card.replaceChildren(h('div', { class: 'col gap w100' },
        lookView(chosen),
        chosen.title ? h('div', { class: 'outfit-head' }, h('strong', {}, chosen.title), chosen.why ? h('p', { class: 'small muted' }, chosen.why) : null) : null,
        h('div', { class: 'look-pieces-label' }, `Pieces in this look (${outfit.length})`),
        h('div', { class: 'pick-grid n' + Math.min(outfit.length, 3) }, outfit.map(i =>
          h('figure', { class: 'pick-item' }, h('img', { src: get(i.image_path), alt: i.name || catLabel(i.category) }),
            h('figcaption', { class: 'small' }, i.name || catLabel(i.category)))))));
      return;
    }
    const cats = BARS.find(b => b[0] === bar)[2];
    const list = items.filter(i => cats.includes(i.category));
    const label = BARS.find(b => b[0] === bar)[1];
    if (!list.length) {
      card.replaceChildren(h('div', { class: 'pick-empty' }, icon('hanger', 40), h('strong', {}, `No ${label.toLowerCase()} yet`),
        h('button', { class: 'btn primary small', onclick: addItemChoice }, 'Add item')));
      return;
    }
    card.replaceChildren(h('div', { class: 'cat-grid' }, list.map(i =>
      h('figure', { class: 'pick-item' }, h('img', { src: get(i.image_path), alt: i.name || label }),
        h('figcaption', { class: 'small' }, i.name || catLabel(i.category))))));
  }
  function draw() { drawCircles(); drawBars(); drawCard(); }

  // ---- the look: the outfit shown on a body like the user's ----
  function lookView(o) {
    const L = looks.get(lookKey(o));
    if (!sp) return h('div', { class: 'look-box look-cta' },
      icon('user', 30), h('strong', {}, 'See this outfit on your body type'),
      h('p', { class: 'muted small' }, 'Add your height, weight and body shape and your stylist will show each outfit on someone built like you.'),
      h('button', { class: 'btn primary small', onclick: () => go('#/closet/profile') }, 'Fill in style profile'));
    if (!L) return h('div', { class: 'look-box look-cta' },
      icon('user', 30), h('strong', {}, 'See it on you'),
      h('p', { class: 'muted small' }, 'Your stylist creates a full-body photo of this outfit on someone with your height, weight and body shape.'),
      h('button', { class: 'btn primary small', onclick: () => makeLook(o) }, 'Create the look'));
    if (L.state === 'loading') return h('div', { class: 'look-box look-loading' },
      h('div', { class: 'look-shimmer' }), h('div', { class: 'look-loading-text' }, h('span', { class: 'ai-dot' }), 'Dressing your look...'));
    if (L.state === 'error') return h('div', { class: 'look-box look-cta' },
      icon('info', 28), h('strong', {}, L.code === 'not_configured' ? 'Outfit photos are almost ready' : 'Could not create this look'),
      h('p', { class: 'muted small' }, L.code === 'not_configured' ? 'This feature is being connected. Your outfit pieces are below.' : L.message),
      L.code === 'not_configured' ? null : h('button', { class: 'btn ghost small', onclick: () => makeLook(o, true) }, 'Try again'));
    return h('figure', { class: 'look-box look-ready' },
      h('img', { src: L.url, alt: 'The outfit worn on your body type', onclick: () => openLook(L.url) }),
      h('div', { class: 'look-actions' },
        h('button', { class: 'look-btn', 'aria-label': 'Make a new version', title: 'New version', onclick: () => makeLook(o, true) }, icon('refresh', 18)),
        h('button', { class: 'look-btn', 'aria-label': 'View full size', title: 'Full size', onclick: () => openLook(L.url) }, icon('eye', 18))));
  }
  function openLook(url) {
    const m = modal('Your look', h('img', { class: 'look-full', src: url, alt: 'The outfit worn on your body type' }), { wide: true });
    return m;
  }
  async function makeLook(o, again = false) {
    if (!sp || !o?.items?.length) return;
    const k = lookKey(o);
    const cur = looks.get(k);
    if (cur?.state === 'loading' || (cur?.state === 'ready' && !again)) return;
    looks.set(k, { state: 'loading' }); drawCard();
    const sorted = o.items.slice().sort((a, b) => REF_ORDER.indexOf(a.category) - REF_ORDER.indexOf(b.category));
    const refs = (await Promise.all(sorted.slice(0, 4).map(async i => ({ id: i.id, image: await smallRef(get(i.image_path)) })))).filter(r => r.image);
    const { data, error } = await sb.functions.invoke('stylist', { body: { action: 'look', item_ids: o.items.map(i => i.id), refs, again } });
    let res = data;
    if (error) res = await error.context?.json?.().catch(() => null) || { error: 'failed', message: error.message };
    looks.set(k, res?.url ? { state: 'ready', url: res.url } : { state: 'error', code: res?.error, message: res?.message || 'Try again in a minute.' });
    if (outfits[sel] && lookKey(outfits[sel]) === k && bar === 'all') drawCard();
  }

  draw();
}

// ---------- add item ----------
export function addItemChoice() {
  const close = () => wrap.remove();
  const gallery = h('input', { type: 'file', accept: 'image/*', class: 'hidden' });
  gallery.onchange = () => { const f = gallery.files[0]; gallery.value = ''; close(); if (f && kindOf(f) === 'image') saveItemScreen(f); };
  const wrap = h('div', { class: 'nv-wrap', onclick: (e) => { if (e.target === wrap) close(); } },
    h('div', { class: 'cs-sheet acc-sheet' },
      h('div', { class: 'cs-grab' }),
      h('div', { class: 'acc-title' }, 'Add item'),
      h('div', { class: 'add-choices' },
        h('button', { class: 'add-choice', onclick: async () => {
          close();
          const f = await openCamera('photo');
          if (!f) return;
          saveItemScreen(f.cameraFilter && f.cameraFilter !== 'normal' ? await filteredPhoto(f, f.cameraFilter) : f);
        } }, h('span', { class: 'add-choice-ic' }, icon('camera', 28)), h('strong', {}, 'Take a picture'), h('span', { class: 'small muted' }, 'Use the camera')),
        h('button', { class: 'add-choice', onclick: () => gallery.click() }, h('span', { class: 'add-choice-ic' }, icon('image', 28)), h('strong', {}, 'Choose from gallery'), h('span', { class: 'small muted' }, 'Pick a photo'))),
      gallery));
  document.body.append(wrap);
  window.addEventListener('hashchange', close, { once: true });
}

function saveItemScreen(file) {
  const url = URL.createObjectURL(file);
  let category = null;
  const close = () => { URL.revokeObjectURL(url); wrap.remove(); };
  const cats = h('div', { class: 'cat-chips' });
  const drawCats = () => cats.replaceChildren(...CATEGORIES.map(([k, label]) =>
    h('button', { class: 'cat-chip' + (category === k ? ' on' : ''), onclick: () => { category = k; drawCats(); save.disabled = false; } }, label)));
  const name = h('input', { class: 'input', maxlength: 60, placeholder: 'Name (optional), for example White linen shirt' });
  const save = h('button', { class: 'btn primary block', disabled: true }, 'Save to closet');
  drawCats();
  save.onclick = async () => {
    if (!category) return toast('Choose what kind of item it is', 'error');
    let path = null;
    try {
      busy(save, true, 'Saving...');
      path = await uploadFile(file);
      const { error } = await sb.from('closet_items').insert({ image_path: path, category, name: name.value.trim() || null });
      if (error) throw error;
      close(); toast('Added to your closet');
      go(location.hash);
    } catch (e) {
      if (path) sb.storage.from('media').remove([path]);
      busy(save, false); fail(e);
    }
  };
  const wrap = h('div', { class: 'acc-screen' },
    h('header', { class: 'page-head' },
      h('button', { class: 'icon-btn', 'aria-label': 'Cancel', onclick: close }, icon('x', 24)),
      h('strong', { class: 'grow center' }, 'New item'), h('span', { style: 'width:38px' })),
    h('div', { class: 'item-form' },
      h('div', { class: 'item-photo' }, h('img', { src: url, alt: '' })),
      h('div', { class: 'field' }, h('span', {}, 'What is it?'), cats),
      h('label', { class: 'field' }, h('span', {}, 'Name'), name),
      save));
  document.body.append(wrap);
  window.addEventListener('hashchange', close, { once: true });
}

// ---------- all items ----------
export async function viewClosetAll(root) {
  let filter = 'all', items = [];
  const chips = h('div', { class: 'cat-chips scroll-x' });
  const grid = h('div', { class: 'closet-grid' }, h('div', { class: 'spinner' }));
  root.append(
    h('header', { class: 'page-head' },
      h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => go('#/closet') }, icon('back', 26)),
      h('strong', { class: 'grow center' }, 'My closet'),
      h('button', { class: 'icon-btn', 'aria-label': 'Add item', onclick: addItemChoice }, icon('add', 24))),
    chips, grid);
  function draw() {
    const counts = Object.fromEntries(CATEGORIES.map(([k]) => [k, items.filter(i => i.category === k).length]));
    chips.replaceChildren(
      h('button', { class: 'cat-chip' + (filter === 'all' ? ' on' : ''), onclick: () => { filter = 'all'; draw(); } }, `All ${items.length}`),
      ...CATEGORIES.filter(([k]) => counts[k]).map(([k, label]) =>
        h('button', { class: 'cat-chip' + (filter === k ? ' on' : ''), onclick: () => { filter = k; draw(); } }, `${label} ${counts[k]}`)));
    const shown = filter === 'all' ? items : items.filter(i => i.category === filter);
    if (!shown.length) {
      grid.replaceChildren(h('div', { class: 'pick-empty span-all' }, icon('hanger', 40), h('strong', {}, 'Nothing here yet'),
        h('button', { class: 'btn primary', onclick: addItemChoice }, 'Add item')));
      return;
    }
    grid.replaceChildren(...shown.map(i => h('button', { class: 'closet-tile', onclick: () => itemDetail(i) },
      h('img', { src: '', 'data-path': i.image_path, alt: i.name || catLabel(i.category), loading: 'lazy' }),
      h('span', { class: 'closet-tile-label small' }, i.name || catLabel(i.category)))));
    signUrls(shown.map(i => i.image_path)).then(get => grid.querySelectorAll('img[data-path]').forEach(img => { img.src = get(img.dataset.path); }));
  }
  function itemDetail(i) {
    const cats = h('select', { class: 'input' }, CATEGORIES.map(([k, label]) => h('option', { value: k, selected: i.category === k }, label)));
    const name = h('input', { class: 'input', maxlength: 60, placeholder: 'Name' }); name.value = i.name || '';
    const save = h('button', { class: 'btn primary grow' }, 'Save');
    const del = h('button', { class: 'btn ghost grow danger-text' }, 'Remove');
    const img = h('img', { class: 'item-detail-img', alt: '' });
    signUrls([i.image_path]).then(get => { img.src = get(i.image_path); });
    const m = modal(i.name || catLabel(i.category), [img, h('label', { class: 'field' }, h('span', {}, 'Type'), cats), h('label', { class: 'field' }, h('span', {}, 'Name'), name), h('div', { class: 'row gap' }, del, save)]);
    save.onclick = async () => {
      const { error } = await sb.from('closet_items').update({ category: cats.value, name: name.value.trim() || null }).eq('id', i.id);
      if (error) return fail(error);
      Object.assign(i, { category: cats.value, name: name.value.trim() || null }); m.close(); draw();
    };
    del.onclick = async () => {
      if (!await confirmDialog('Remove this item from your closet?', 'Remove')) return;
      const { error } = await sb.from('closet_items').delete().eq('id', i.id);
      if (error) return fail(error);
      sb.storage.from('media').remove([i.image_path]);
      items = items.filter(x => x.id !== i.id); m.close(); draw();
    };
  }
  items = await loadItems();
  draw();
}

// ---------- style profile (the AI stylist's info about you) ----------
const STYLES = ['Casual', 'Classic', 'Streetwear', 'Sporty', 'Elegant', 'Minimalist', 'Bohemian', 'Modest', 'Vintage', 'Business'];
const VIBES = ['Calm', 'Bold', 'Romantic', 'Edgy', 'Fresh', 'Cozy', 'Playful', 'Confident'];
const HAIR = ['Black', 'Dark brown', 'Light brown', 'Blonde', 'Red', 'Auburn', 'Gray', 'Dyed'];
const HAIR_LENGTH = ['Shaved', 'Very short', 'Short', 'Chin length', 'Shoulder length', 'Long', 'Very long'];
const HAIR_TEXTURE = ['Straight', 'Wavy', 'Curly', 'Coily', 'Braids', 'Locs'];
const EYES = ['Dark brown', 'Brown', 'Hazel', 'Green', 'Blue', 'Gray'];
const SKIN = ['Fair', 'Light', 'Medium', 'Olive', 'Tan', 'Deep'];
const SHAPES = ['Rectangle', 'Triangle', 'Inverted triangle', 'Hourglass', 'Oval'];
const FITS = ['Slim', 'Regular', 'Relaxed', 'Oversized'];
const COLORS = [['Black', '#111'], ['White', '#fff'], ['Gray', '#9ca3af'], ['Beige', '#d6c3a5'], ['Brown', '#7a4a2a'], ['Navy', '#1e3a8a'],
  ['Blue', '#3b82f6'], ['Green', '#16a34a'], ['Olive', '#6b7a2a'], ['Red', '#dc2626'], ['Pink', '#ec4899'], ['Purple', '#8b5cf6'],
  ['Yellow', '#facc15'], ['Orange', '#f97316']];

export async function viewStyleProfile(root) {
  const [{ data: sp, error }, { data: priv }] = await Promise.all([
    sb.from('style_profiles').select('*').eq('user_id', state.me.id).maybeSingle(),
    sb.from('user_private').select('gender').eq('user_id', state.me.id).maybeSingle(),
  ]);
  if (error) return fail(error);
  const v = { styles: [], vibes: [], fav_colors: [], avoid_colors: [], ...(sp || {}) };
  let newPhoto = null, removePhoto = false;

  const height = h('input', { class: 'input', type: 'number', inputmode: 'numeric', min: 100, max: 250, placeholder: 'cm' });
  const weight = h('input', { class: 'input', type: 'number', inputmode: 'decimal', min: 25, max: 300, step: 0.5, placeholder: 'kg' });
  if (sp) { height.value = sp.height_cm; weight.value = sp.weight_kg; }

  const chips = (options, key, multi = true, max = 8) => {
    const box = h('div', { class: 'cat-chips' });
    const draw = () => box.replaceChildren(...options.map(o => {
      const on = multi ? v[key].includes(o) : v[key] === o;
      return h('button', { type: 'button', class: 'cat-chip' + (on ? ' on' : ''), onclick: () => {
        if (multi) { v[key] = on ? v[key].filter(x => x !== o) : (v[key].length < max ? [...v[key], o] : v[key]); }
        else v[key] = on ? null : o;
        draw();
      } }, o);
    }));
    draw();
    return box;
  };
  const colorChips = (key, other) => {
    const box = h('div', { class: 'color-chips' });
    const draw = () => box.replaceChildren(...COLORS.map(([name, hex]) => {
      const on = v[key].includes(name), blocked = v[other].includes(name);
      return h('button', { type: 'button', class: 'color-chip' + (on ? ' on' : ''), disabled: blocked, title: name, 'aria-label': name, onclick: () => {
        v[key] = on ? v[key].filter(x => x !== name) : [...v[key], name]; draw(); otherDraws[other]?.();
      } }, h('i', { style: `background:${hex}` }), h('span', {}, name));
    }));
    otherDraws[key] = draw; draw();
    return box;
  };
  const otherDraws = {};

  const photoBox = h('div', { class: 'sp-photo' });
  const gallery = h('input', { type: 'file', accept: 'image/*', class: 'hidden' });
  gallery.onchange = () => { const f = gallery.files[0]; gallery.value = ''; if (f && kindOf(f) === 'image') { newPhoto = f; removePhoto = false; drawPhoto(); } };
  async function drawPhoto() {
    let src = '';
    if (newPhoto) src = URL.createObjectURL(newPhoto);
    else if (v.photo_path && !removePhoto) src = (await signUrls([v.photo_path]))(v.photo_path);
    photoBox.replaceChildren(
      h('div', { class: 'sp-photo-img' + (src ? '' : ' empty') }, src ? h('img', { src, alt: '' }) : icon('user', 34)),
      h('div', { class: 'col gap-s' },
        h('strong', {}, 'Your photo (optional)'),
        h('span', { class: 'small muted' }, 'Helps the stylist match colours to your hair and skin, and copy your hairstyle onto your outfit looks. Only you and the stylist see it.'),
        h('div', { class: 'row gap-s wrap' },
          h('button', { type: 'button', class: 'btn ghost small', onclick: async () => {
            const f = await openCamera('photo'); if (!f) return;
            newPhoto = f.cameraFilter && f.cameraFilter !== 'normal' ? await filteredPhoto(f, f.cameraFilter) : f; removePhoto = false; drawPhoto();
          } }, icon('camera', 16), ' Take'),
          h('button', { type: 'button', class: 'btn ghost small', onclick: () => gallery.click() }, icon('image', 16), ' Choose'),
          (src ? h('button', { type: 'button', class: 'btn ghost small danger-text', onclick: () => { newPhoto = null; removePhoto = true; drawPhoto(); } }, 'Remove') : null))));
  }
  drawPhoto();

  const save = h('button', { class: 'btn primary block' }, sp ? 'Save' : 'Save and meet your stylist');
  save.onclick = async () => {
    const hcm = parseInt(height.value, 10), wkg = parseFloat(weight.value);
    if (!(hcm >= 100 && hcm <= 250)) return toast('Enter your height in cm (100 to 250)', 'error');
    if (!(wkg >= 25 && wkg <= 300)) return toast('Enter your weight in kg (25 to 300)', 'error');
    let uploaded = null;
    try {
      busy(save, true, 'Saving...');
      const row = { height_cm: hcm, weight_kg: wkg, styles: v.styles, vibes: v.vibes, hair_color: v.hair_color || null, hair_length: v.hair_length || null, hair_texture: v.hair_texture || null,
        eye_color: v.eye_color || null, skin_tone: v.skin_tone || null, body_shape: v.body_shape || null, fit: v.fit || null,
        fav_colors: v.fav_colors, avoid_colors: v.avoid_colors };
      if (newPhoto) { uploaded = await uploadFile(newPhoto); row.photo_path = uploaded; }
      else if (removePhoto) row.photo_path = null;
      const { error: err } = sp
        ? await sb.from('style_profiles').update(row).eq('user_id', state.me.id)
        : await sb.from('style_profiles').insert(row);
      if (err) throw err;
      if ((newPhoto || removePhoto) && sp?.photo_path) sb.storage.from('media').remove([sp.photo_path]);
      toast('Style profile saved');
      go('#/closet');
    } catch (e) {
      if (uploaded) sb.storage.from('media').remove([uploaded]);
      busy(save, false); fail(e);
    }
  };

  const section = (title, sub, ...kids) => h('section', { class: 'sp-section' }, h('h3', {}, title), sub ? h('p', { class: 'small muted' }, sub) : null, ...kids);
  root.append(
    h('header', { class: 'page-head' },
      h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => go('#/closet') }, icon('back', 26)),
      h('strong', { class: 'grow center' }, 'Style profile'), h('span', { style: 'width:38px' })),
    h('div', { class: 'sp' },
      h('p', { class: 'muted small center' }, 'Your AI stylist uses this to pick outfits from your closet. It stays private.'),
      section('Body', 'Required', h('div', { class: 'row gap' },
        h('label', { class: 'field grow' }, h('span', {}, 'Height (cm)'), height),
        h('label', { class: 'field grow' }, h('span', {}, 'Weight (kg)'), weight)),
        h('p', { class: 'small muted' }, priv?.gender ? `Gender: ${priv.gender === 'female' ? 'Female' : 'Male'} (from Edit profile)` : 'Tip: set your gender in Edit profile for better suggestions.')),
      section('Preferred style', 'Pick as many as you like', chips(STYLES, 'styles')),
      section('Vibe', 'How you want to feel', chips(VIBES, 'vibes')),
      section('Hair colour', null, chips(HAIR, 'hair_color', false)),
      section('Hair length', 'Used for your outfit looks', chips(HAIR_LENGTH, 'hair_length', false)),
      section('Hair texture', null, chips(HAIR_TEXTURE, 'hair_texture', false)),
      section('Eye colour', null, chips(EYES, 'eye_color', false)),
      section('Skin tone', null, chips(SKIN, 'skin_tone', false)),
      section('Body shape', 'Optional', chips(SHAPES, 'body_shape', false)),
      section('Fit you like', null, chips(FITS, 'fit', false)),
      section('Colours you love', null, colorChips('fav_colors', 'avoid_colors')),
      section('Colours to avoid', null, colorChips('avoid_colors', 'fav_colors')),
      section('Photo', null, photoBox, gallery),
      save));
}

// ---------- chat with the AI stylist ----------
const STYLIST_IDEAS = ['What should I wear today?', 'Outfit for a date night', 'What goes with my favourite shirt?', 'What is missing from my closet?'];
const FACE_SHAPES = { oval: 'Oval', round: 'Round', square: 'Square', heart: 'Heart', diamond: 'Diamond', oblong: 'Oblong', triangle: 'Triangle' };
const cap = (v) => v ? v[0].toUpperCase() + v.slice(1) : '';

// A selfie is shrunk on the phone and sent once for the reading; it is never stored.
function readPhoto(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file), img = new Image();
    img.onload = () => {
      const k = Math.min(1, 1024 / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * k); c.height = Math.round(img.naturalHeight * k);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', 0.86));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('That file is not a photo we can read.')); };
    img.src = url;
  });
}
function pickPhoto(selfie) {
  return new Promise((resolve) => {
    const input = h('input', { type: 'file', accept: 'image/*', hidden: true });
    if (selfie) input.setAttribute('capture', 'user');
    input.onchange = () => { resolve(input.files?.[0] || null); input.remove(); };
    document.body.append(input); input.click();
  });
}

// The face reading result, shown inside the stylist's message
function faceCard(c) {
  if (!c?.face_found) return null;
  const swatch = (x, avoid) => h('div', { class: 'fr-sw' + (avoid ? ' avoid' : '') },
    h('span', { class: 'fr-dot', style: `background:${x.hex}` }), h('span', { class: 'fr-sw-name' }, x.name));
  const swatches = (title, list, avoid) => list?.length ? h('div', { class: 'fr-block' }, h('div', { class: 'fr-label' }, title),
    h('div', { class: 'fr-swatches' }, list.map(x => swatch(x, avoid)))) : null;
  const list = (items) => h('ul', {}, items.map(t => h('li', {}, t)));
  // longer advice folds into sections so the card stays easy to scroll
  const section = (title, items, open) => items?.length ? h('details', { class: 'fr-sec', ...(open ? { open: '' } : {}) },
    h('summary', {}, h('span', {}, title), h('span', { class: 'fr-count' }, String(items.length)), icon('chevDown', 16)), list(items)) : null;
  return h('div', { class: 'face-card' },
    h('div', { class: 'fr-top' },
      h('div', { class: 'fr-shape' }, h('span', { class: 'fr-shape-ic ' + c.face_shape }), h('div', {},
        h('div', { class: 'fr-label' }, 'Face shape'), h('strong', {}, FACE_SHAPES[c.face_shape] || cap(c.face_shape)))),
      c.season ? h('div', { class: 'fr-season' }, h('div', { class: 'fr-label' }, 'Colour season'), h('strong', {}, c.season)) : null),
    c.shape_reason ? h('p', { class: 'fr-reason' }, c.shape_reason) : null,
    h('div', { class: 'fr-chips' },
      c.undertone ? h('span', { class: 'fr-chip' }, cap(c.undertone) + ' undertone') : null,
      c.contrast ? h('span', { class: 'fr-chip' }, cap(c.contrast) + ' contrast') : null,
      c.metals ? h('span', { class: 'fr-chip' }, c.metals) : null),
    swatches('Your best colours', c.best_colors),
    swatches('Best neutrals', c.best_neutrals),
    swatches('Colours to avoid', c.avoid_colors, true),
    swatches('Lip, blush and brow shades', c.beauty_colors),
    c.combos?.length ? h('div', { class: 'fr-block' }, h('div', { class: 'fr-label' }, 'Outfit colour combos'),
      h('div', { class: 'fr-combos' }, c.combos.map(t => h('span', { class: 'fr-combo' }, t)))) : null,
    h('div', { class: 'fr-secs' },
      section('Necklines and collars', c.necklines, true),
      section('Haircuts and styling', c.hair),
      section('Hair colour ideas', c.hair_colors),
      section('Glasses', c.glasses),
      section('Earrings', c.earrings),
      section('Necklaces', c.necklaces),
      section('Hats and scarves', c.hats_scarves),
      section('Prints and fabrics', c.patterns),
      section('Makeup and grooming', c.beauty),
      section('What to avoid', c.avoid_tips),
      section('Accessories', c.accessories)));     // older readings
}

// A stylist answer should be plain text. Older answers were sometimes saved with the model's
// raw JSON (and data it was given) around them: show only the reply and its clothes.
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
export function cleanStylistMessage(m) {
  if (m.role !== 'assistant' || !/"reply"\s*:/.test(m.body || '')) return m;
  const body = m.body;
  let reply = '', ids = [];
  for (let at = body.lastIndexOf('"reply"'); at > 0 && !reply; at = body.lastIndexOf('"reply"', at - 1)) {
    const start = body.lastIndexOf('{', at), end = body.lastIndexOf('}');
    try { const o = JSON.parse(body.slice(start, end + 1)); reply = String(o.reply || ''); ids = Array.isArray(o.item_ids) ? o.item_ids : []; } catch { /* try the regex below */ }
  }
  if (!reply) {
    const r = body.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (r) { try { reply = JSON.parse('"' + r[1] + '"'); } catch { reply = r[1]; } }
    const tail = body.slice(body.indexOf('"item_ids"') >= 0 ? body.indexOf('"item_ids"') : body.length);
    ids = tail.match(UUID_RE) || [];
  }
  if (!reply) return m;
  return { ...m, body: reply.trim(), item_ids: (m.item_ids && m.item_ids.length) ? m.item_ids : ids };
}

export async function viewStylistChat(root, cleanups) {
  document.body.classList.add('chat-mode');
  cleanups.push(() => document.body.classList.remove('chat-mode'));
  const chat = h('div', { class: 'chat stylist-chat' });
  const msgsEl = h('div', { class: 'msgs' });
  const notice = h('div');
  const nameEl = h('div', { class: 'strong ellipsis' }, 'AI stylist');
  let nickname = '';
  chat.append(msgsEl);
  root.append(
    h('header', { class: 'chat-head' },
      h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => go('#/closet') }, icon('back', 26)),
      h('button', { class: 'stylist-id', 'aria-label': 'Give your stylist a nickname', onclick: () => renameStylist() },
        h('div', { class: 'stylist-av' }, icon('star', 18)),
        h('div', { class: 'grow min0' }, nameEl, h('div', { class: 'muted small ellipsis' }, 'Your AI stylist'))),
      h('button', { class: 'icon-btn', 'aria-label': 'Style profile', title: 'Style profile', onclick: () => go('#/closet/profile') }, icon('settings', 22)),
      h('button', { class: 'icon-btn', 'aria-label': 'More', title: 'More', onclick: () => sheet(nickname || 'AI stylist', [
        { label: nickname ? 'Change nickname' : 'Give a nickname', run: renameStylist },
        { label: 'Read my face', run: faceFlow },
        { label: 'Style profile', run: () => go('#/closet/profile') },
        { label: 'Clear chat', run: clearChat, danger: true },
      ]) }, icon('dotsV', 22))),
    chat, notice);

  const text = h('textarea', { class: 'composer-input', rows: 1, maxlength: 1000, placeholder: 'Ask your stylist...' });
  const sendBtn = h('button', { class: 'link-btn strong', hidden: true, type: 'submit' }, 'Send');
  const faceBtn = h('button', { type: 'button', class: 'icon-btn composer-face', 'aria-label': 'Read my face', title: 'Read my face', onclick: () => faceFlow() }, icon('faceScan', 22));
  const composer = h('form', { class: 'composer' }, faceBtn, text, sendBtn);
  text.oninput = () => { text.style.height = 'auto'; text.style.height = Math.min(120, text.scrollHeight) + 'px'; sendBtn.hidden = !text.value.trim(); };
  text.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer:fine)').matches) { e.preventDefault(); composer.requestSubmit(); } });
  root.append(composer);

  const [{ data: history, error }, items, { data: sp }, { data: settings }] = await Promise.all([
    sb.from('stylist_messages').select('*').eq('user_id', state.me.id).order('created_at').limit(200),
    loadItems(),
    sb.from('style_profiles').select('user_id').eq('user_id', state.me.id).maybeSingle(),
    sb.from('stylist_settings').select('nickname').eq('user_id', state.me.id).maybeSingle(),
  ]);
  if (error) fail(error);
  const setName = (n) => { nickname = (n || '').trim(); nameEl.textContent = nickname || 'AI stylist'; };
  setName(settings?.nickname);
  const get = await signUrls(items.map(i => i.image_path));
  const byId = new Map(items.map(i => [i.id, i]));
  let sending = false;

  if (!sp) notice.replaceChildren(h('button', { class: 'stylist-notice', onclick: () => go('#/closet/profile') },
    h('span', {}, h('strong', {}, 'Fill in your style profile'), h('span', { class: 'small' }, 'Your height, weight and style help your stylist give better advice')), icon('back', 16, 'flip')));

  function bubble(m) {
    m = cleanStylistMessage(m);
    const mine = m.role === 'user';
    const pics = (m.item_ids || []).map(id => byId.get(id)).filter(Boolean);
    return h('div', { class: 'msg' + (mine ? ' mine' : '') + (m.pending ? ' pending' : '') },
      h('div', { class: 'bubble' + (mine ? '' : ' stylist-bubble') },
        m.card?.type === 'face_request' ? h('span', { class: 'msg-text face-req' }, icon('faceScan', 16), m.body) : h('span', { class: 'msg-text' }, m.body),
        m.card?.type === 'face' ? faceCard(m.card) : null,
        pics.length ? h('div', { class: 'stylist-items' }, pics.map(i =>
          h('figure', {}, h('img', { src: get(i.image_path), alt: i.name || catLabel(i.category) }), h('figcaption', {}, i.name || catLabel(i.category))))) : null));
  }
  function welcome() {
    return h('div', { class: 'stylist-welcome' },
      h('div', { class: 'stylist-av big' }, icon('star', 30)),
      h('strong', {}, 'Hi ' + (state.me.full_name || state.me.username).split(' ')[0] + (nickname ? `, it's ${nickname}` : '')),
      h('p', { class: 'muted small' }, items.length ? `I can see the ${items.length} item${items.length > 1 ? 's' : ''} in your closet. Ask me anything about what to wear.` : 'Your closet is empty for now. Add some clothes and I can build outfits from them, or ask me any style question.'),
      h('div', { class: 'stylist-ideas' },
        h('button', { class: 'cat-chip face-chip', onclick: () => faceFlow() }, icon('faceScan', 16), 'Read my face'),
        STYLIST_IDEAS.map(q => h('button', { class: 'cat-chip', onclick: () => send(q) }, q))));
  }
  const typing = h('div', { class: 'msg' }, h('div', { class: 'bubble typing' }, h('span'), h('span'), h('span')));
  const list = [...(history || [])];
  function draw() {
    msgsEl.replaceChildren(...(list.length ? list.map(bubble) : [welcome()]), ...(sending ? [typing] : []));
    chat.scrollTop = chat.scrollHeight;
  }
  draw();

  async function send(body) {
    body = body.trim();
    if (!body || sending) return;
    const temp = { role: 'user', body, pending: true };
    list.push(temp); sending = true; draw();
    const { data, error } = await sb.functions.invoke('stylist', { body: { action: 'chat', message: body } });
    sending = false;
    let res = data;
    if (error) res = await error.context?.json?.().catch(() => null) || { message: error.message };
    if (res?.user && res?.assistant) {
      list.splice(list.indexOf(temp), 1, res.user, res.assistant);
      draw();
      return;
    }
    list.splice(list.indexOf(temp), 1);
    draw();
    if (!text.value) { text.value = body; text.oninput(); }
    toast(res?.message || 'Your stylist could not answer. Try again.');
  }
  composer.onsubmit = (e) => {
    e.preventDefault();
    const body = text.value.trim(); if (!body || sending) return;
    text.value = ''; text.oninput();
    send(body);
  };

  async function faceFlow() {
    if (sending) return;
    const m = modal('Read my face', [
      h('div', { class: 'face-intro' },
        h('div', { class: 'face-intro-ic' }, icon('faceScan', 34)),
        h('p', {}, 'Your stylist looks at your face shape and colouring, then tells you which necklines, hairstyles and glasses suit you, and which colours to wear and avoid.'),
        h('p', { class: 'muted small' }, 'For the best reading: one face, looking at the camera, in daylight, no filter, hair off your face. The photo is only used for this reading and is not saved.')),
      h('div', { class: 'col gap' },
        h('button', { class: 'btn primary', onclick: () => { m.close(); start(true); } }, icon('camera', 18), 'Take a selfie'),
        h('button', { class: 'btn ghost', onclick: () => { m.close(); start(false); } }, icon('image', 18), 'Choose a photo')),
    ]);
    async function start(selfie) {
      const file = await pickPhoto(selfie);
      if (!file) return;
      let image;
      try { image = await readPhoto(file); } catch (e) { return toast(e.message); }
      const temp = { role: 'user', body: 'Read my face', card: { type: 'face_request' }, pending: true };
      list.push(temp); sending = true; draw();
      const { data, error } = await sb.functions.invoke('stylist', { body: { action: 'face', image, lang: navigator.language } });
      sending = false;
      let res = data;
      if (error) res = await error.context?.json?.().catch(() => null) || { message: error.message };
      list.splice(list.indexOf(temp), 1);
      if (res?.user && res?.assistant) list.push(res.user, res.assistant);
      else toast(res?.message || 'Your stylist could not read that photo. Try again.');
      draw();
    }
  }

  function renameStylist() {
    const input = h('input', { class: 'input', maxlength: 24, value: nickname, placeholder: 'For example: Ines, Max, Coco' });
    const save = async (value) => {
      const v = (value || '').trim();
      const { error } = await sb.from('stylist_settings').upsert({ user_id: state.me.id, nickname: v || null, updated_at: new Date().toISOString() });
      if (error) return fail(error);
      setName(v); m.close(); draw();
      toast(v ? `Your stylist is now ${v}` : 'Nickname removed');
    };
    const m = modal('Your stylist\'s nickname', [
      h('p', { class: 'muted small' }, 'Pick a name for your stylist. It shows at the top of the chat, and your stylist will answer to it.'),
      input,
      h('div', { class: 'row end gap', style: 'margin-top:12px' },
        nickname ? h('button', { class: 'btn ghost', onclick: () => save('') }, 'Remove') : null,
        h('button', { class: 'btn primary', onclick: () => save(input.value) }, 'Save')),
    ]);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(input.value); });
    setTimeout(() => input.focus(), 50);
  }

  async function clearChat() {
    if (!list.length) return;
    if (!await confirmDialog('All messages with your AI stylist will be deleted.', 'Clear chat')) return;
    const { error } = await sb.from('stylist_messages').delete().eq('user_id', state.me.id);
    if (error) return fail(error);
    list.length = 0; draw();
  }
}
