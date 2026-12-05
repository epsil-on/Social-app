// Create flow: Post / Reel / Story chooser, gallery, in-app camera, editors.
import { sb, state, h, icon, go, toast, fail, modal, sheet, busy, kindOf, uploadFile, avatar,
  signUrls, searchUsers, userRow, createRecorder, debounce } from './core.js';

// ---------- filters (CSS for preview, identical pixel math for saved photos) ----------
export const FILTERS = {
  normal: { label: 'Normal', css: '' },
  vivid: { label: 'Vivid', css: 'saturate(1.45) contrast(1.12) brightness(1.03)' },
  warm: { label: 'Warm', css: 'sepia(0.25) saturate(1.25) brightness(1.03)' },
  cool: { label: 'Cool', css: 'hue-rotate(-12deg) saturate(0.95) brightness(1.04)' },
  mono: { label: 'Mono', css: 'grayscale(1) contrast(1.05)' },
  noir: { label: 'Noir', css: 'grayscale(1) contrast(1.45) brightness(0.92)' },
  fade: { label: 'Fade', css: 'contrast(0.82) brightness(1.08) saturate(0.8)' },
  vintage: { label: 'Vintage', css: 'sepia(0.45) contrast(0.95) brightness(1.03) saturate(0.9)' },
};
export function filterCss(name) { return FILTERS[name]?.css || 'none'; }

function filterMatrix(css) {
  // 3x4 affine matrix in 0..1 colour space, composed from CSS filter functions (Filter Effects spec)
  let M = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]];
  const mul = (F) => { // F: 3x4, result = F applied after M
    M = F.map(r => [0, 1, 2, 3].map(j => r[0] * M[0][j] + r[1] * M[1][j] + r[2] * M[2][j] + (j === 3 ? r[3] : 0)));
  };
  for (const [, fn, raw] of css.matchAll(/([a-z-]+)\(([^)]+)\)/g)) {
    const v = parseFloat(raw);
    if (fn === 'brightness') mul([[v, 0, 0, 0], [0, v, 0, 0], [0, 0, v, 0]]);
    else if (fn === 'contrast') { const o = 0.5 - 0.5 * v; mul([[v, 0, 0, o], [0, v, 0, o], [0, 0, v, o]]); }
    else if (fn === 'saturate') mul([[0.213 + 0.787 * v, 0.715 - 0.715 * v, 0.072 - 0.072 * v, 0], [0.213 - 0.213 * v, 0.715 + 0.285 * v, 0.072 - 0.072 * v, 0], [0.213 - 0.213 * v, 0.715 - 0.715 * v, 0.072 + 0.928 * v, 0]]);
    else if (fn === 'grayscale') { const a = 1 - Math.min(1, v); mul([[0.2126 + 0.7874 * a, 0.7152 - 0.7152 * a, 0.0722 - 0.0722 * a, 0], [0.2126 - 0.2126 * a, 0.7152 + 0.2848 * a, 0.0722 - 0.0722 * a, 0], [0.2126 - 0.2126 * a, 0.7152 - 0.7152 * a, 0.0722 + 0.9278 * a, 0]]); }
    else if (fn === 'sepia') { const a = 1 - Math.min(1, v); mul([[0.393 + 0.607 * a, 0.769 - 0.769 * a, 0.189 - 0.189 * a, 0], [0.349 - 0.349 * a, 0.686 + 0.314 * a, 0.168 - 0.168 * a, 0], [0.272 - 0.272 * a, 0.534 - 0.534 * a, 0.131 + 0.869 * a, 0]]); }
    else if (fn === 'hue-rotate') {
      const t = v * Math.PI / 180, c = Math.cos(t), s = Math.sin(t);
      mul([[0.213 + c * 0.787 - s * 0.213, 0.715 - c * 0.715 - s * 0.715, 0.072 - c * 0.072 + s * 0.928, 0],
        [0.213 - c * 0.213 + s * 0.143, 0.715 + c * 0.285 + s * 0.140, 0.072 - c * 0.072 - s * 0.283, 0],
        [0.213 - c * 0.213 - s * 0.787, 0.715 - c * 0.715 + s * 0.715, 0.072 + c * 0.928 + s * 0.072, 0]]);
    }
  }
  return M;
}
function applyFilterToCanvas(ctx, w, h, name) {
  const css = FILTERS[name]?.css;
  if (!css) return;
  const M = filterMatrix(css);
  const img = ctx.getImageData(0, 0, w, h), d = img.data;
  const o = M.map(r => r[3] * 255);
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    d[i] = M[0][0] * r + M[0][1] * g + M[0][2] * b + o[0];
    d[i + 1] = M[1][0] * r + M[1][1] * g + M[1][2] * b + o[1];
    d[i + 2] = M[2][0] * r + M[2][1] * g + M[2][2] * b + o[2];
  }
  ctx.putImageData(img, 0, 0);
}
function loadImage(src) {
  return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Could not read the image')); i.src = src; });
}
function canvasBlob(c, type = 'image/jpeg', q = 0.9) { return new Promise(r => c.toBlob(r, type, q)); }
function drawCover(ctx, src, sw, sh, W, H) {
  const s = Math.max(W / sw, H / sh);
  ctx.drawImage(src, (W - sw * s) / 2, (H - sh * s) / 2, sw * s, sh * s);
}
// Photo with filter, longest side 1600px, saved as JPEG
async function filteredPhoto(file, name) {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImage(url);
    const scale = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight));
    const c = document.createElement('canvas');
    c.width = Math.round(img.naturalWidth * scale); c.height = Math.round(img.naturalHeight * scale);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, c.width, c.height);
    applyFilterToCanvas(ctx, c.width, c.height, name);
    return new File([await canvasBlob(c)], 'photo.jpg', { type: 'image/jpeg' });
  } finally { URL.revokeObjectURL(url); }
}

// ---------- chooser + gallery ----------
const galleryInput = h('input', { type: 'file', class: 'hidden' });
document.body.append(galleryInput);
galleryInput.addEventListener('change', () => {
  const files = [...galleryInput.files];
  galleryInput.value = '';
  if (!files.length) return;
  state.pendingCreate = { kind: galleryInput.dataset.kind, files };
  window.dispatchEvent(new CustomEvent('create-files'));
});
const ACCEPT = { post: 'image/*,video/*', story: 'image/*,video/*', reel: 'video/*' };

// Must run inside a click handler so the browser allows the gallery to open
export function openGallery(kind) {
  galleryInput.accept = ACCEPT[kind];
  galleryInput.multiple = kind === 'post';
  galleryInput.dataset.kind = kind;
  galleryInput.click();
}
export function startCreate(kind) {
  state.pendingCreate = null;
  openGallery(kind);
  go('#/create/' + kind);
}
export function openCreateMenu() {
  sheet('Create', [
    { label: 'Post', run: () => startCreate('post') },
    { label: 'Reel', run: () => startCreate('reel') },
    { label: 'Story', run: () => startCreate('story') },
  ]);
}

const TITLES = { post: 'New post', reel: 'New reel', story: 'Add to story' };

export async function viewCreateMedia(root, cleanups, kind) {
  if (!kind) { // #/create without a choice
    document.body.classList.add('create-mode');
    cleanups.push(() => document.body.classList.remove('create-mode'));
    root.append(h('div', { class: 'cr-screen' }, crTop('Create'),
      h('div', { class: 'cr-choices' }, ['post', 'reel', 'story'].map(k =>
        h('button', { class: 'cr-choice', onclick: () => startCreate(k) }, icon(k === 'reel' ? 'reels' : k === 'story' ? 'plus' : 'image', 28),
          h('strong', {}, k === 'post' ? 'Post' : k === 'reel' ? 'Reel' : 'Story'))))));
    return;
  }
  document.body.classList.add('create-mode');
  cleanups.push(() => document.body.classList.remove('create-mode'));
  const screen = h('div', { class: 'cr-screen' });
  root.append(screen);

  const onFiles = () => {
    const p = state.pendingCreate;
    if (!p || p.kind !== kind) return;
    state.pendingCreate = null;
    const files = p.files.filter(f => kind === 'reel' ? kindOf(f) === 'video' : ['image', 'video'].includes(kindOf(f)));
    if (files.length !== p.files.length) toast(kind === 'reel' ? 'Reels need a video' : 'Some files were skipped (unsupported type)', 'error');
    if (!files.length) return;
    openEditor(files);
  };
  window.addEventListener('create-files', onFiles);
  cleanups.push(() => window.removeEventListener('create-files', onFiles));

  function showPicker() {
    screen.replaceChildren(crTop(TITLES[kind]),
      h('div', { class: 'cr-pick' },
        h('button', { class: 'cr-tile', onclick: async () => {
          const f = await openCamera(kind === 'reel' ? 'video' : kind === 'post' ? 'photo' : 'both');
          if (f) openEditor([f]);
        } }, icon('camera', 34), h('strong', {}, 'Camera'), h('span', { class: 'small' }, kind === 'reel' ? 'Record a video' : kind === 'post' ? 'Take a photo' : 'Photo or video')),
        h('button', { class: 'cr-tile', onclick: () => openGallery(kind) }, icon('image', 34), h('strong', {}, 'Gallery'),
          h('span', { class: 'small' }, kind === 'reel' ? 'Choose a video' : kind === 'post' ? 'Up to 10 photos or videos' : 'Choose a photo or video'))));
  }
  function openEditor(files) {
    if (kind === 'story') storyEditor(screen, cleanups, files[0], showPicker);
    else postEditor(screen, cleanups, kind, files, showPicker);
  }
  showPicker();
  onFiles();
}

function crTop(title, right) {
  return h('header', { class: 'cr-top' },
    h('button', { class: 'icon-btn light', 'aria-label': 'Close', onclick: () => history.length > 1 ? history.back() : go('#/') }, icon('x', 26)),
    h('strong', { class: 'grow center' }, title), right || h('span', { style: 'width:38px' }));
}

// ---------- in-app camera ----------
export function openCamera(mode = 'both') {
  return new Promise(async (resolve) => {
    let facing = 'user', stream = null, recorder = null, chunks = [], recStart = 0, timer = null;
    let current = mode === 'video' ? 'video' : 'photo';
    const video = h('video', { class: 'cam-video', playsinline: true, autoplay: true }); video.muted = true;
    const timeEl = h('span', { class: 'cam-time', hidden: true });
    const shutter = h('button', { class: 'cam-shutter', 'aria-label': 'Capture' });
    const modes = h('div', { class: 'cam-modes' });
    const overlay = h('div', { class: 'cam' },
      video, timeEl,
      h('div', { class: 'cam-top' },
        h('button', { class: 'icon-btn light', 'aria-label': 'Close camera', onclick: () => done(null) }, icon('x', 28)),
        h('button', { class: 'icon-btn light', 'aria-label': 'Switch camera', onclick: flip }, icon('flip', 28))),
      h('div', { class: 'cam-bottom' }, modes, shutter));
    document.body.append(overlay);
    function drawModes() {
      const opts = mode === 'both' ? ['photo', 'video'] : [mode];
      modes.replaceChildren(...opts.map(m => h('button', { class: current === m ? 'on' : '', onclick: () => { if (!recorder) { current = m; drawModes(); } } }, m === 'photo' ? 'Photo' : 'Video')));
      shutter.classList.toggle('video', current === 'video');
    }
    drawModes();
    async function start() {
      stream?.getTracks().forEach(t => t.stop());
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: mode !== 'photo' });
      } catch (e) {
        try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing } }); }
        catch { toast('Camera not available. Allow camera access in your browser settings.', 'error'); return done(null); }
      }
      video.srcObject = stream;
      video.classList.toggle('mirror', facing === 'user');
    }
    function flip() { if (recorder) return; facing = facing === 'user' ? 'environment' : 'user'; start(); }
    function done(file) {
      clearInterval(timer);
      try { recorder?.state === 'recording' && recorder.stop(); } catch {}
      stream?.getTracks().forEach(t => t.stop());
      overlay.remove();
      resolve(file);
    }
    shutter.onclick = async () => {
      if (!stream) return;
      if (current === 'photo') {
        const c = document.createElement('canvas');
        c.width = video.videoWidth; c.height = video.videoHeight;
        const ctx = c.getContext('2d');
        if (facing === 'user') { ctx.translate(c.width, 0); ctx.scale(-1, 1); }
        ctx.drawImage(video, 0, 0);
        const blob = await canvasBlob(c, 'image/jpeg', 0.92);
        return done(new File([blob], 'camera.jpg', { type: 'image/jpeg' }));
      }
      if (!recorder) {
        if (!window.MediaRecorder) return toast('Video recording is not supported in this browser', 'error');
        const type = ['video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t)) || '';
        recorder = new MediaRecorder(stream, type ? { mimeType: type } : undefined);
        chunks = [];
        recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
        recorder.onstop = () => {
          const t = (recorder.mimeType || 'video/webm').split(';')[0];
          done(new File([new Blob(chunks, { type: t })], 'camera.' + (t === 'video/mp4' ? 'mp4' : 'webm'), { type: t }));
        };
        recorder.start(250); recStart = Date.now();
        shutter.classList.add('recording'); timeEl.hidden = false;
        timer = setInterval(() => {
          const s = Math.floor((Date.now() - recStart) / 1000);
          timeEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
          if (s >= 60) recorder.stop();
        }, 250);
      } else recorder.stop();
    };
    start();
  });
}

// ---------- post / reel editor ----------
function postEditor(screen, cleanups, kind, files, back) {
  const items = files.slice(0, 10).map(f => ({ file: f, type: kindOf(f), filter: 'normal', url: URL.createObjectURL(f) }));
  cleanups.push(() => items.forEach(i => URL.revokeObjectURL(i.url)));
  let cur = 0;
  const stage = h('div', { class: 'pe-stage' });
  const filtersRow = h('div', { class: 'pe-filters' });
  const thumbs = h('div', { class: 'pe-thumbs' });
  const caption = h('textarea', { class: 'input', rows: 3, maxlength: 2200, placeholder: kind === 'reel' ? 'Describe your reel...' : 'Write a caption...' });
  const share = h('button', { class: 'btn primary block' }, 'Share');
  const addPick = h('input', { type: 'file', accept: 'image/*,video/*', multiple: true, class: 'hidden' });
  addPick.onchange = () => {
    const more = [...addPick.files].filter(f => ['image', 'video'].includes(kindOf(f)));
    addPick.value = '';
    for (const f of more) if (items.length < 10) items.push({ file: f, type: kindOf(f), filter: 'normal', url: URL.createObjectURL(f) });
    draw();
  };

  function draw() {
    if (!items.length) return back();
    cur = Math.min(cur, items.length - 1);
    const it = items[cur];
    const media = it.type === 'video'
      ? h('video', { src: it.url, playsinline: true, autoplay: true, loop: true, controls: kind === 'reel' })
      : h('img', { src: it.url, alt: '' });
    media.style.filter = filterCss(it.filter);
    if (it.type === 'video') media.muted = kind !== 'reel';
    stage.replaceChildren(media);
    filtersRow.replaceChildren(...(it.type === 'image' ? Object.entries(FILTERS).map(([k, f]) => {
      const prev = h('img', { src: it.url, alt: '' }); prev.style.filter = filterCss(k);
      return h('button', { class: 'pe-filter' + (it.filter === k ? ' on' : ''), onclick: () => { it.filter = k; draw(); } }, prev, h('span', { class: 'small' }, f.label));
    }) : [h('p', { class: 'muted small' }, 'Filters apply to photos.')]));
    thumbs.replaceChildren(...items.map((x, i) => {
      const t = x.type === 'video' ? h('video', { src: x.url + '#t=0.1', muted: true, preload: 'metadata' }) : h('img', { src: x.url, alt: '' });
      if (x.type === 'image') t.style.filter = filterCss(x.filter);
      return h('div', { class: 'pe-thumb' + (i === cur ? ' on' : '') },
        h('button', { class: 'pe-thumb-btn', onclick: () => { cur = i; draw(); } }, t),
        h('button', { class: 'pe-thumb-x', 'aria-label': 'Remove', onclick: () => { URL.revokeObjectURL(x.url); items.splice(i, 1); draw(); } }, icon('x', 12)));
    }), ...(kind === 'post' && items.length < 10 ? [h('button', { class: 'pe-add', 'aria-label': 'Add more', onclick: () => addPick.click() }, icon('add', 22))] : []));
  }

  share.onclick = async () => {
    const uploaded = [];
    try {
      const media = [];
      for (let i = 0; i < items.length; i++) {
        busy(share, true, items.length > 1 ? `Uploading ${i + 1} of ${items.length}...` : 'Uploading...');
        const it = items[i];
        const file = it.type === 'image' && it.filter !== 'normal' ? await filteredPhoto(it.file, it.filter) : it.file;
        const path = await uploadFile(file);
        uploaded.push(path);
        media.push({ path, type: it.type });
      }
      busy(share, true, 'Publishing...');
      const { error } = await sb.from('posts').insert({ kind, caption: caption.value.trim(), media });
      if (error) throw error;
      toast(kind === 'reel' ? 'Reel shared' : 'Post shared');
      go(kind === 'reel' ? '#/reels' : '#/u/' + state.me.username);
    } catch (e) {
      if (uploaded.length) sb.storage.from('media').remove(uploaded);
      busy(share, false); fail(e);
    }
  };

  screen.replaceChildren(crTop(TITLES[kind]),
    h('div', { class: 'pe' }, stage, kind === 'post' ? filtersRow : null, kind === 'post' ? thumbs : null,
      h('div', { class: 'pe-form' }, caption, share), addPick));
  if (kind === 'reel') { items.splice(1); }
  draw();
}

// ---------- story editor ----------
const COLORS = ['#ffffff', '#111111', '#e0245e', '#f5a623', '#f8e71c', '#2fbf71', '#2f80ed', '#9b51e0'];
const TEXT_STYLES = {
  classic: { label: 'Classic', font: '700 {s}px -apple-system, "Segoe UI", Roboto, Arial, sans-serif', css: '700 1em -apple-system, "Segoe UI", Roboto, Arial, sans-serif' },
  serif: { label: 'Serif', font: 'italic 600 {s}px Georgia, "Times New Roman", serif', css: 'italic 600 1em Georgia, "Times New Roman", serif' },
  script: { label: 'Script', font: '700 {s}px "Dancing Script", cursive', css: '700 1em "Dancing Script", cursive' },
  mono: { label: 'Mono', font: '600 {s}px ui-monospace, Menlo, Consolas, monospace', css: '600 1em ui-monospace, Menlo, Consolas, monospace' },
  strong: { label: 'Strong', font: '900 {s}px Impact, "Arial Black", sans-serif', css: '900 1em Impact, "Arial Black", sans-serif' },
};
const esc = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const svgUrl = (svg) => 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
function pillSvg(text, { bg = '#ffffff', fg = '#111111', icon: ic = '' } = {}) {
  const w = Math.max(120, Math.round(28 * text.length * 0.7 + (ic ? 58 : 28) + 30));
  return { w, h: 72, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="72" viewBox="0 0 ${w} 72">
    <rect x="2" y="2" width="${w - 4}" height="68" rx="16" fill="${bg}"/>
    ${ic ? `<g transform="translate(20 18)" fill="none" stroke="${fg}" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">${ic}</g>` : ''}
    <text x="${ic ? 58 : w / 2}" y="46" font-family="Arial, Helvetica, sans-serif" font-size="28" font-weight="700" fill="${fg}" ${ic ? '' : 'text-anchor="middle"'}>${esc(text)}</text></svg>` };
}
const STICKERS = [
  { id: 'time', label: 'Time', make: () => { const t = new Date().toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }); return pillSvg(t, { icon: '<circle cx="18" cy="18" r="15"/><path d="M18 9v9l6 4"/>' }); } },
  { id: 'date', label: 'Date', make: () => pillSvg(new Date().toLocaleDateString(undefined, { day: 'numeric', month: 'short' }).toUpperCase(), { bg: '#111111', fg: '#ffffff' }) },
  { id: 'location', label: 'Location', ask: 'Where are you?', make: (t) => pillSvg(t, { fg: '#e0245e', icon: '<path d="M18 33s-12-10.5-12-19a12 12 0 0 1 24 0c0 8.5-12 19-12 19z"/><circle cx="18" cy="14" r="4"/>' }) },
  { id: 'mention', label: 'Mention', ask: 'Username to mention', make: (t) => pillSvg('@' + t.replace(/^@/, ''), { fg: '#2f80ed' }) },
  { id: 'hashtag', label: 'Hashtag', ask: 'Hashtag', make: (t) => pillSvg('#' + t.replace(/^#/, '').replace(/\s+/g, ''), { fg: '#9b51e0' }) },
  { id: 'heart', label: 'Heart', make: () => ({ w: 120, h: 110, svg: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="110" viewBox="0 0 24 22"><path d="M12 21s-7.5-4.6-9.5-9.3C1 8 3.5 4.5 7 4.5c2 0 3.6 1.1 5 3 1.4-1.9 3-3 5-3 3.5 0 6 3.5 4.5 7.2C19.5 16.4 12 21 12 21z" fill="#e0245e" stroke="#fff" stroke-width="1.2"/></svg>' }) },
  { id: 'star', label: 'Star', make: () => ({ w: 120, h: 120, svg: '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="120" viewBox="0 0 24 24"><path d="M12 1.8l3.1 6.4 7 1-5.1 4.9 1.2 7-6.2-3.3-6.2 3.3 1.2-7L1.9 9.2l7-1z" fill="#f8c51c" stroke="#fff" stroke-width="1"/></svg>' }) },
  { id: 'vibes', label: 'Good vibes', make: () => ({ w: 300, h: 80, svg: '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="80" viewBox="0 0 300 80"><defs><linearGradient id="g" x1="0" x2="1"><stop offset="0" stop-color="#f5a623"/><stop offset=".5" stop-color="#e0245e"/><stop offset="1" stop-color="#7b3fe4"/></linearGradient></defs><rect x="2" y="2" width="296" height="76" rx="38" fill="url(#g)"/><text x="150" y="51" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="32" font-weight="800" fill="#fff">GOOD VIBES</text></svg>' }) },
  { id: 'hello', label: 'Hello', make: () => ({ w: 230, h: 90, svg: '<svg xmlns="http://www.w3.org/2000/svg" width="230" height="90" viewBox="0 0 230 90"><rect x="4" y="4" width="222" height="82" rx="14" fill="none" stroke="#fff" stroke-width="5"/><text x="115" y="60" text-anchor="middle" font-family="Georgia, serif" font-style="italic" font-size="44" font-weight="700" fill="#fff">hello</text></svg>' }) },
];

function textInput(initial = {}) {
  return new Promise(resolve => {
    let color = initial.color || '#ffffff', style = initial.style || 'classic', bg = !!initial.bg;
    const ta = h('textarea', { class: 'se-textarea', rows: 3, maxlength: 200, placeholder: 'Type something' });
    ta.value = initial.text || '';
    const preview = () => {
      ta.style.font = TEXT_STYLES[style].css.replace('1em', '28px');
      ta.style.color = bg ? (color === '#ffffff' || color === '#f8e71c' ? '#111' : '#fff') : color;
      ta.style.background = bg ? color : 'transparent';
    };
    const colors = h('div', { class: 'se-colors' });
    const styles = h('div', { class: 'se-styles' });
    const drawControls = () => {
      colors.replaceChildren(...COLORS.map(c => h('button', { class: 'se-color' + (c === color ? ' on' : ''), style: `background:${c}`, 'aria-label': 'Colour', onclick: () => { color = c; drawControls(); } })),
        h('button', { class: 'se-bgtoggle' + (bg ? ' on' : ''), onclick: () => { bg = !bg; drawControls(); } }, 'Background'));
      styles.replaceChildren(...Object.entries(TEXT_STYLES).map(([k, s]) => h('button', { class: k === style ? 'on' : '', onclick: () => { style = k; drawControls(); } }, s.label)));
      preview();
    };
    const wrap = h('div', { class: 'se-textmode' },
      h('div', { class: 'se-textbar' },
        h('button', { class: 'btn light small', onclick: () => { wrap.remove(); resolve(null); } }, 'Cancel'),
        h('span', { class: 'grow' }),
        h('button', { class: 'btn light small', onclick: () => { wrap.remove(); resolve(ta.value.trim() ? { text: ta.value.trim(), color, style, bg } : null); } }, 'Done')),
      styles, ta, colors);
    document.body.append(wrap);
    drawControls();
    setTimeout(() => ta.focus(), 50);
  });
}
function askText(title, placeholder) {
  return new Promise(resolve => {
    const input = h('input', { class: 'input', maxlength: 40, placeholder });
    const ok = h('button', { class: 'btn primary block', type: 'submit' }, 'Add');
    const form = h('form', { class: 'col gap' }, input, ok);
    let answered = false;
    const m = modal(title, form, { onClose: () => { if (!answered) resolve(null); } });
    setTimeout(() => input.focus(), 50);
    form.onsubmit = (e) => { e.preventDefault(); if (!input.value.trim()) return; answered = true; m.close(); resolve(input.value.trim()); };
  });
}

function storyEditor(screen, cleanups, file, back) {
  const baseType = kindOf(file);
  const baseUrl = URL.createObjectURL(file);
  const extraUrls = [];
  cleanups.push(() => { URL.revokeObjectURL(baseUrl); extraUrls.forEach(u => URL.revokeObjectURL(u)); });
  let filter = 'normal', items = [], strokes = [], selected = null, music = null, drawing = false;
  let pen = { color: '#ffffff', width: 0.012 };

  const base = baseType === 'video'
    ? h('video', { class: 'se-base', src: baseUrl, playsinline: true, autoplay: true, loop: true })
    : h('img', { class: 'se-base', src: baseUrl, alt: '' });
  if (baseType === 'video') base.muted = true;
  const drawCanvas = h('canvas', { class: 'se-draw' });
  const layer = h('div', { class: 'se-layer' });
  const stage = h('div', { class: 'se-stage' }, base, drawCanvas, layer);
  const itemBar = h('div', { class: 'se-itembar', hidden: true });
  const tools = h('div', { class: 'se-tools' });
  const filterRow = h('div', { class: 'se-filters', hidden: true });
  const drawBar = h('div', { class: 'se-drawbar', hidden: true });
  const publishBtn = h('button', { class: 'se-pub', onclick: () => publish('all') }, avatar(state.me.avatar_path, 26), h('span', {}, 'Your story'));
  const closeBtn = h('button', { class: 'se-pub close', onclick: () => publish('close_friends') }, h('span', { class: 'cf-dot' }, icon('star', 14)), h('span', {}, 'Close friends'));
  const progress = h('div', { class: 'se-progress', hidden: true });

  const tool = (name, label, fn) => h('button', { class: 'se-tool', 'aria-label': label, title: label, onclick: fn }, icon(name, 24), h('span', {}, label));
  tools.append(
    tool('pen', 'Draw', startDraw),
    tool('type', 'Text', addText),
    tool('image', 'Picture', () => picPick.click()),
    tool('sticker', 'Sticker', chooseSticker),
    tool('music', 'Music', () => musicPick.click()),
    tool('filter', 'Filter', () => { filterRow.hidden = !filterRow.hidden; }));
  const picPick = h('input', { type: 'file', accept: 'image/*', class: 'hidden' });
  const musicPick = h('input', { type: 'file', accept: 'audio/*', class: 'hidden' });
  picPick.onchange = () => {
    const f = picPick.files[0]; picPick.value = '';
    if (!f || kindOf(f) !== 'image') return;
    const u = URL.createObjectURL(f); extraUrls.push(u);
    addItem({ type: 'image', src: u, w: 0.5 });
  };
  musicPick.onchange = async () => {
    const f = musicPick.files[0]; musicPick.value = '';
    if (!f || kindOf(f) !== 'audio') return;
    const title = await askText('Song title', f.name.replace(/\.[^.]+$/, '').slice(0, 40)) ?? f.name.replace(/\.[^.]+$/, '').slice(0, 40);
    if (music) removeItem(music.item);
    const p = pillSvg(title.slice(0, 40), { icon: '<path d="M12 27V8l17-3v17"/><circle cx="8" cy="27" r="4"/><circle cx="25" cy="22" r="4"/>' });
    const item = addItem({ type: 'sticker', src: svgUrl(p.svg), w: Math.min(0.8, p.w / 600), ratio: p.h / p.w, isMusic: true });
    music = { file: f, title, item, audio: new Audio(URL.createObjectURL(f)) };
    extraUrls.push(music.audio.src);
    music.audio.loop = true; music.audio.play().catch(() => {});
  };
  cleanups.push(() => music?.audio.pause());

  Object.entries(FILTERS).forEach(([k, f]) => {
    const thumb = baseType === 'image' ? h('img', { src: baseUrl, alt: '' }) : h('video', { src: baseUrl + '#t=0.1', muted: true, preload: 'metadata' });
    thumb.style.filter = filterCss(k);
    filterRow.append(h('button', { class: 'se-filter' + (k === 'normal' ? ' on' : ''), 'data-k': k, onclick: () => {
      filter = k; base.style.filter = filterCss(k);
      filterRow.querySelectorAll('.se-filter').forEach(b => b.classList.toggle('on', b.dataset.k === k));
    } }, thumb, h('span', {}, f.label)));
  });

  // --- items (text, stickers, pictures): drag to move, pinch or buttons to resize ---
  function sizeItem(it) {
    const W = stage.clientWidth;
    it.el.style.left = it.x * 100 + '%'; it.el.style.top = it.y * 100 + '%';
    if (it.type === 'text') it.el.style.fontSize = (0.075 * W * it.scale) + 'px';
    else it.el.style.width = (it.w * W * it.scale) + 'px';
  }
  function addItem(data) {
    const it = { x: 0.5, y: 0.45, scale: 1, ...data };
    if (it.type === 'text') {
      it.el = h('div', { class: 'se-item se-text' });
      renderText(it);
    } else {
      it.el = h('img', { class: 'se-item se-img' + (it.type === 'image' ? ' photo' : ''), src: it.src, alt: '', draggable: 'false' });
    }
    items.push(it); layer.append(it.el); sizeItem(it); attachDrag(it); select(it);
    return it;
  }
  function renderText(it) {
    const fg = it.bg ? (it.color === '#ffffff' || it.color === '#f8e71c' ? '#111111' : '#ffffff') : it.color;
    it.el.replaceChildren(...it.text.split('\n').map(line => h('div', {}, h('span', { style: `background:${it.bg ? it.color : 'transparent'};color:${fg}` }, line))));
    it.el.style.font = TEXT_STYLES[it.style].css;
    if (it.el.isConnected) sizeItem(it);
  }
  function removeItem(it) {
    it.el.remove(); items = items.filter(x => x !== it);
    if (music?.item === it) { music.audio.pause(); music = null; }
    if (selected === it) select(null);
  }
  function select(it) {
    selected = it;
    items.forEach(x => x.el.classList.toggle('sel', x === it));
    itemBar.hidden = !it;
    if (!it) return;
    itemBar.replaceChildren(...[
      h('button', { class: 'btn light small', onclick: () => { it.scale = Math.max(0.3, it.scale / 1.15); sizeItem(it); } }, 'Smaller'),
      h('button', { class: 'btn light small', onclick: () => { it.scale = Math.min(4, it.scale * 1.15); sizeItem(it); } }, 'Bigger'),
      it.type === 'text' ? h('button', { class: 'btn light small', onclick: async () => {
        const r = await textInput(it); if (r) { Object.assign(it, r); renderText(it); }
      } }, 'Edit') : null,
      h('button', { class: 'btn light small danger-text', onclick: () => removeItem(it) }, 'Remove')].filter(Boolean));
  }
  function attachDrag(it) {
    const pts = new Map(); let startDist = 0, startScale = 1, ox = 0, oy = 0;
    it.el.addEventListener('pointerdown', (e) => {
      if (drawing) return;
      e.stopPropagation(); it.el.setPointerCapture(e.pointerId);
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      select(it);
      const r = stage.getBoundingClientRect();
      ox = e.clientX - (r.left + it.x * r.width); oy = e.clientY - (r.top + it.y * r.height);
      if (pts.size === 2) { const [a, b] = [...pts.values()]; startDist = Math.hypot(a.x - b.x, a.y - b.y); startScale = it.scale; }
    });
    it.el.addEventListener('pointermove', (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pts.size === 2) {
        const [a, b] = [...pts.values()];
        it.scale = Math.min(4, Math.max(0.3, startScale * Math.hypot(a.x - b.x, a.y - b.y) / (startDist || 1)));
      } else {
        const r = stage.getBoundingClientRect();
        it.x = Math.min(1, Math.max(0, (e.clientX - ox - r.left) / r.width));
        it.y = Math.min(1, Math.max(0, (e.clientY - oy - r.top) / r.height));
      }
      sizeItem(it);
    });
    const up = (e) => pts.delete(e.pointerId);
    it.el.addEventListener('pointerup', up); it.el.addEventListener('pointercancel', up);
    it.el.addEventListener('wheel', (e) => { e.preventDefault(); it.scale = Math.min(4, Math.max(0.3, it.scale * (e.deltaY < 0 ? 1.08 : 0.92))); sizeItem(it); }, { passive: false });
  }
  layer.addEventListener('pointerdown', (e) => { if (e.target === layer) select(null); });

  async function addText() { select(null); const r = await textInput(); if (r) addItem({ type: 'text', ...r }); }
  function chooseSticker() {
    select(null);
    const grid = h('div', { class: 'sticker-grid' });
    const m = modal('Stickers', grid);
    STICKERS.forEach(s => {
      const preview = s.make(s.label);
      grid.append(h('button', { class: 'sticker-cell', onclick: async () => {
        m.close();
        let text = null;
        if (s.ask) { text = await askText(s.label, s.ask); if (!text) return; }
        const made = s.make(text);
        addItem({ type: 'sticker', src: svgUrl(made.svg), w: Math.min(0.8, made.w / 600), ratio: made.h / made.w });
      } }, h('img', { src: svgUrl(preview.svg), alt: s.label }), h('span', { class: 'small' }, s.label)));
    });
  }

  // --- drawing ---
  function fitCanvas() {
    const r = stage.getBoundingClientRect(), dpr = window.devicePixelRatio || 1;
    drawCanvas.width = Math.round(r.width * dpr); drawCanvas.height = Math.round(r.height * dpr);
    paintStrokes(drawCanvas.getContext('2d'), drawCanvas.width, drawCanvas.height);
  }
  function paintStrokes(ctx, W, H, clear = true) {
    if (clear) ctx.clearRect(0, 0, W, H);
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    for (const s of strokes) {
      ctx.strokeStyle = s.color; ctx.lineWidth = s.width * W;
      ctx.beginPath();
      s.pts.forEach(([x, y], i) => i ? ctx.lineTo(x * W, y * H) : ctx.moveTo(x * W, y * H));
      if (s.pts.length === 1) ctx.lineTo(s.pts[0][0] * W + 0.1, s.pts[0][1] * H);
      ctx.stroke();
    }
  }
  function startDraw() {
    select(null); drawing = true;
    stage.classList.add('drawing'); tools.hidden = true; filterRow.hidden = true; drawBar.hidden = false;
    drawDrawBar();
  }
  function drawDrawBar() {
    drawBar.replaceChildren(
      h('div', { class: 'se-colors' }, COLORS.map(c => h('button', { class: 'se-color' + (c === pen.color ? ' on' : ''), style: `background:${c}`, 'aria-label': 'Pen colour', onclick: () => { pen.color = c; drawDrawBar(); } }))),
      h('div', { class: 'row gap-s' },
        ...[[0.006, 'Thin'], [0.012, 'Medium'], [0.025, 'Thick']].map(([w, l]) => h('button', { class: 'btn light small' + (pen.width === w ? ' on' : ''), onclick: () => { pen.width = w; drawDrawBar(); } }, l)),
        h('span', { class: 'grow' }),
        h('button', { class: 'btn light small', disabled: !strokes.length, onclick: () => { strokes.pop(); fitCanvas(); drawDrawBar(); } }, 'Undo'),
        h('button', { class: 'btn light small', onclick: () => { drawing = false; stage.classList.remove('drawing'); tools.hidden = false; drawBar.hidden = true; } }, 'Done')));
  }
  let curStroke = null;
  drawCanvas.addEventListener('pointerdown', (e) => {
    if (!drawing) return;
    drawCanvas.setPointerCapture(e.pointerId);
    const r = drawCanvas.getBoundingClientRect();
    curStroke = { color: pen.color, width: pen.width, pts: [[(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]] };
    strokes.push(curStroke); fitCanvas();
  });
  drawCanvas.addEventListener('pointermove', (e) => {
    if (!curStroke) return;
    const r = drawCanvas.getBoundingClientRect();
    curStroke.pts.push([(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height]);
    paintStrokes(drawCanvas.getContext('2d'), drawCanvas.width, drawCanvas.height);
  });
  const endStroke = () => { if (curStroke) { curStroke = null; drawDrawBar(); } };
  drawCanvas.addEventListener('pointerup', endStroke); drawCanvas.addEventListener('pointercancel', endStroke);

  // --- render overlays at 1080x1920 ---
  async function renderOverlay(ctx, W, H) {
    paintStrokes(ctx, W, H, false); // never clear: the photo may already be on this canvas
    const domW = stage.clientWidth, f = W / domW;
    await document.fonts.load('700 40px "Dancing Script"').catch(() => {});
    for (const it of items) {
      const cx = it.x * W, cy = it.y * H;
      if (it.type === 'text') {
        const fs = 0.075 * domW * it.scale * f;
        ctx.font = TEXT_STYLES[it.style].font.replace('{s}', fs.toFixed(1));
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        const lines = it.text.split('\n'), lh = fs * 1.35, top = cy - (lines.length * lh) / 2 + lh / 2;
        const fg = it.bg ? (it.color === '#ffffff' || it.color === '#f8e71c' ? '#111111' : '#ffffff') : it.color;
        lines.forEach((line, i) => {
          const y = top + i * lh;
          if (it.bg && line) {
            const w = ctx.measureText(line).width + fs * 0.7;
            ctx.fillStyle = it.color;
            ctx.beginPath(); ctx.roundRect(cx - w / 2, y - lh / 2, w, lh, fs * 0.25); ctx.fill();
          } else if (!it.bg) { ctx.shadowColor = 'rgba(0,0,0,.35)'; ctx.shadowBlur = fs * 0.12; }
          ctx.fillStyle = fg; ctx.fillText(line, cx, y);
          ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0;
        });
      } else {
        const img = await loadImage(it.src);
        const w = it.w * domW * it.scale * f, hgt = w * (it.ratio || img.naturalHeight / img.naturalWidth);
        if (it.type === 'image') {
          ctx.save(); ctx.beginPath(); ctx.roundRect(cx - w / 2, cy - hgt / 2, w, hgt, w * 0.05); ctx.clip();
          ctx.drawImage(img, cx - w / 2, cy - hgt / 2, w, hgt); ctx.restore();
        } else ctx.drawImage(img, cx - w / 2, cy - hgt / 2, w, hgt);
      }
    }
  }

  async function publish(audience) {
    if (audience === 'close_friends') {
      const { count, error } = await sb.from('close_friends').select('friend_id', { count: 'exact', head: true }).eq('owner_id', state.me.id);
      if (error) return fail(error);
      if (!count) { await manageCloseFriends(true); const r = await sb.from('close_friends').select('friend_id', { count: 'exact', head: true }).eq('owner_id', state.me.id); if (!r.count) return; }
    }
    select(null);
    const uploaded = [];
    const setBusy = (t) => { progress.hidden = !t; progress.textContent = t || ''; publishBtn.disabled = closeBtn.disabled = !!t; };
    try {
      setBusy('Preparing...');
      const W = 1080, H = 1920;
      const row = { audience, filter };
      if (baseType === 'image') {
        const c = document.createElement('canvas'); c.width = W; c.height = H;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H);
        const img = await loadImage(baseUrl);
        drawCover(ctx, img, img.naturalWidth, img.naturalHeight, W, H);
        applyFilterToCanvas(ctx, W, H, filter);
        await renderOverlay(ctx, W, H);
        setBusy('Uploading...');
        row.media_path = await uploadFile(new File([await canvasBlob(c, 'image/jpeg', 0.9)], 'story.jpg', { type: 'image/jpeg' }));
        row.media_type = 'image';
        row.filter = 'normal'; // already applied to the pixels
        uploaded.push(row.media_path);
      } else {
        setBusy('Uploading video...');
        row.media_path = await uploadFile(file); row.media_type = 'video'; uploaded.push(row.media_path);
        if (items.length || strokes.length) {
          const c = document.createElement('canvas'); c.width = W; c.height = H;
          await renderOverlay(c.getContext('2d'), W, H);
          row.overlay_path = await uploadFile(new File([await canvasBlob(c, 'image/png')], 'overlay.png', { type: 'image/png' }));
          uploaded.push(row.overlay_path);
        }
      }
      if (music) {
        setBusy('Uploading music...');
        row.music_path = await uploadFile(music.file); row.music_title = music.title.slice(0, 80); uploaded.push(row.music_path);
      }
      setBusy('Publishing...');
      const { error } = await sb.from('stories').insert(row);
      if (error) throw error;
      music?.audio.pause();
      toast(audience === 'close_friends' ? 'Shared with close friends' : 'Added to your story');
      go('#/');
    } catch (e) {
      if (uploaded.length) sb.storage.from('media').remove(uploaded);
      setBusy(null); fail(e);
    }
  }

  screen.replaceChildren(
    h('div', { class: 'se' },
      h('div', { class: 'se-top' },
        h('button', { class: 'icon-btn light', 'aria-label': 'Back', onclick: () => { music?.audio.pause(); back(); } }, icon('back', 26)),
        h('span', { class: 'grow' }),
        baseType === 'video' ? h('button', { class: 'icon-btn light', 'aria-label': 'Sound', onclick: (e) => { base.muted = !base.muted; e.currentTarget.replaceChildren(icon(base.muted ? 'mute' : 'volume', 22)); } }, icon('mute', 22)) : null),
      h('div', { class: 'se-main' }, stage, tools),
      itemBar, filterRow, drawBar, progress,
      h('div', { class: 'se-bottom' }, publishBtn, closeBtn),
      picPick, musicPick));
  const ro = new ResizeObserver(() => { fitCanvas(); items.forEach(sizeItem); });
  ro.observe(stage);
  cleanups.push(() => ro.disconnect());
}

// ---------- close friends list ----------
export function manageCloseFriends(fromStory = false) {
  return new Promise(async (resolve) => {
    const list = h('div', { class: 'list' }, h('div', { class: 'spinner' }));
    const q = h('input', { type: 'search', class: 'input', placeholder: 'Search people to add' });
    const results = h('div', { class: 'list' });
    modal('Close friends', [
      h('p', { class: 'muted small' }, fromStory ? 'Your close friends list is empty. Add people, then share again.'
        : 'Only people on this list see stories you share to Close friends. They are not told when you add or remove them.'),
      q, results, h('h4', {}, 'On your list'), list,
    ], { onClose: () => resolve() });
    let ids = new Set();
    async function load() {
      const { data, error } = await sb.from('close_friends').select('friend_id, profiles!close_friends_friend_id_fkey(id,username,full_name,avatar_path)').eq('owner_id', state.me.id).order('created_at', { ascending: false });
      if (error) return fail(error);
      ids = new Set(data.map(r => r.friend_id));
      await signUrls(data.map(r => r.profiles.avatar_path));
      list.replaceChildren(...(data.length ? data.map(r => userRow(r.profiles, h('button', { class: 'btn ghost small', onclick: async () => {
        const { error: e2 } = await sb.from('close_friends').delete().eq('owner_id', state.me.id).eq('friend_id', r.friend_id);
        if (e2) return fail(e2); load(); search();
      } }, 'Remove'))) : [h('p', { class: 'muted center' }, 'No one yet')]));
    }
    const search = debounce(async () => {
      if (!q.value.trim()) return results.replaceChildren();
      try {
        const users = await searchUsers(q.value, 10);
        await signUrls(users.map(u => u.avatar_path));
        results.replaceChildren(...users.map(u => userRow(u, ids.has(u.id) ? h('span', { class: 'muted small' }, 'Added') : h('button', { class: 'btn primary small', onclick: async () => {
          const { error } = await sb.from('close_friends').insert({ friend_id: u.id });
          if (error) return fail(error); load(); search();
        } }, 'Add'))));
      } catch (e) { fail(e); }
    }, 300);
    q.oninput = search;
    load();
  });
}
export { createRecorder };
