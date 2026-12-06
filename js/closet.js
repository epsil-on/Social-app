// Closet: today's pick, wardrobe grid, adding items by camera or gallery.
import { sb, state, h, icon, go, toast, fail, modal, confirmDialog, busy, signUrls, uploadFile, kindOf } from './core.js';
import { openCamera, filteredPhoto } from './create.js';

export const CATEGORIES = [
  ['top', 'Tops'], ['bottom', 'Bottoms'], ['dress', 'Dresses'], ['outerwear', 'Coats & jackets'],
  ['shoes', 'Shoes'], ['accessory', 'Accessories'], ['bag', 'Bags'], ['sport', 'Sport'],
];
const catLabel = (k) => (CATEGORIES.find(c => c[0] === k) || [k, k])[1];

async function loadItems() {
  const { data, error } = await sb.from('closet_items').select('*').eq('owner_id', state.me.id).order('created_at', { ascending: false });
  if (error) { fail(error); return []; }
  await signUrls(data.map(i => i.image_path));
  return data;
}

// Same outfit all day, a new one each day: seeded by the date
function seeded(seed) { let s = seed; return () => { s = (s * 1664525 + 1013904223) % 4294967296; return s / 4294967296; }; }
function todaysPick(items) {
  const d = new Date();
  const rnd = seeded(d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate() + state.me.id.charCodeAt(0));
  const pickOne = (cat) => { const list = items.filter(i => i.category === cat); return list.length ? list[Math.floor(rnd() * list.length)] : null; };
  const tops = items.filter(i => i.category === 'top').length, dresses = items.filter(i => i.category === 'dress').length;
  const useDress = dresses && (!tops || rnd() < dresses / (dresses + tops));
  const outfit = useDress ? [pickOne('dress')] : [pickOne('top'), pickOne('bottom')];
  outfit.push(pickOne('outerwear'), pickOne('shoes'), pickOne('accessory') || pickOne('bag'));
  return outfit.filter(Boolean);
}

export async function viewCloset(root) {
  const pick = h('div', { class: 'pick-card' }, h('div', { class: 'spinner' }));
  root.append(
    h('header', { class: 'page-head closet-head' }, h('strong', { class: 'grow center' }, 'Closet')),
    h('div', { class: 'closet-page' },
      h('h2', { class: 'todays-pick' }, "Today's pick"),
      h('p', { class: 'muted small center' }, new Date().toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' })),
      pick,
      h('div', { class: 'closet-bars' },
        h('button', { class: 'closet-bar', onclick: () => go('#/closet/all') }, icon('hanger', 22), 'Closet'),
        h('button', { class: 'closet-bar primary', onclick: addItemChoice }, icon('add', 22), 'Add item'))));
  const items = await loadItems();
  const outfit = todaysPick(items);
  if (!outfit.length) {
    pick.replaceChildren(h('div', { class: 'pick-empty' }, icon('hanger', 40),
      h('strong', {}, items.length ? 'Add tops, bottoms or dresses' : 'Your closet is empty'),
      h('p', { class: 'muted small' }, items.length ? 'Today\'s pick builds an outfit from your tops, bottoms, dresses, shoes and jackets.'
        : 'Add photos of your clothes and you will get an outfit suggestion here every day.')));
    return;
  }
  const get = await signUrls(outfit.map(i => i.image_path));
  pick.replaceChildren(h('div', { class: 'pick-grid n' + outfit.length }, outfit.map(i =>
    h('figure', { class: 'pick-item' }, h('img', { src: get(i.image_path), alt: i.name || catLabel(i.category) }),
      h('figcaption', { class: 'small' }, i.name || catLabel(i.category))))));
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
