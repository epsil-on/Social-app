// Closet: today's pick, wardrobe grid, adding items by camera or gallery.
import { sb, state, h, icon, go, toast, fail, modal, confirmDialog, busy, signUrls, uploadFile, kindOf } from './core.js';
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
// Bars under the circles: All shows the chosen outfit, the rest show clothes of that type
const BARS = [['all', 'All'], ['shoes', 'Shoes', ['shoes']], ['shirts', 'Shirts', ['top']], ['pants', 'Pants', ['bottom']],
  ['accessories', 'Accessories', ['accessory', 'bag']], ['dresses', 'Dresses', ['dress']]];

export async function viewCloset(root) {
  const circles = h('div', { class: 'sugg-row' });
  const bars = h('div', { class: 'closet-cats' });
  const card = h('div', { class: 'pick-card' }, h('div', { class: 'spinner' }));
  root.append(
    h('header', { class: 'page-head closet-head' }, h('strong', { class: 'grow center' }, 'Closet')),
    h('div', { class: 'closet-page' },
      h('h2', { class: 'todays-pick' }, "Today's pick"),
      h('p', { class: 'muted small center' }, new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })),
      circles, bars, card,
      h('div', { class: 'closet-bars' },
        h('button', { class: 'closet-bar', onclick: () => go('#/closet/all') }, icon('hanger', 22), 'Closet'),
        h('button', { class: 'closet-bar primary', onclick: addItemChoice }, icon('add', 22), 'Add item'))));

  const items = await loadItems();
  const outfits = suggestions(items);
  let sel = 0, bar = 'all';
  const get = await signUrls(items.map(i => i.image_path));

  function drawCircles() {
    if (!outfits.length) {
      circles.replaceChildren(...Array.from({ length: 6 }, () => h('div', { class: 'sugg empty' }, icon('shirtHanger', 28))));
      return;
    }
    circles.replaceChildren(...outfits.map((o, k) => {
      const main = o.find(i => ['dress', 'top'].includes(i.category)) || o[0];
      const second = o.find(i => i !== main && ['bottom', 'shoes', 'outerwear'].includes(i.category));
      return h('button', { class: 'sugg' + (k === sel ? ' on' : ''), 'aria-label': 'Outfit ' + (k + 1), onclick: () => { sel = k; bar = 'all'; draw(); } },
        h('img', { src: get(main.image_path), alt: '' }),
        second ? h('img', { class: 'sugg-2', src: get(second.image_path), alt: '' }) : null);
    }));
  }
  function drawBars() {
    bars.replaceChildren(...BARS.map(([k, label]) => h('button', { class: 'closet-cat' + (bar === k ? ' on' : ''), onclick: () => { bar = k; draw(); } }, label)));
  }
  function drawCard() {
    if (bar === 'all') {
      const outfit = outfits[sel];
      if (!outfit) {
        card.replaceChildren(h('div', { class: 'pick-empty' }, icon('hanger', 40),
          h('strong', {}, items.length ? 'Add shirts, pants or dresses' : 'Your closet is empty'),
          h('p', { class: 'muted small' }, items.length ? 'Outfit suggestions are built from your shirts, pants, dresses, shoes and accessories.'
            : 'Add photos of your clothes and you will get outfit suggestions here every day.')));
        return;
      }
      card.replaceChildren(h('div', { class: 'pick-grid n' + outfit.length }, outfit.map(i =>
        h('figure', { class: 'pick-item' }, h('img', { src: get(i.image_path), alt: i.name || catLabel(i.category) }),
          h('figcaption', { class: 'small' }, i.name || catLabel(i.category))))));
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
