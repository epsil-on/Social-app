// Create flow: Post / Reel / Story chooser, gallery, in-app camera, editors.
import { player } from './player.js';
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
export async function filteredPhoto(file, name) {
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
// Open the story editor with a picture (and optionally a song) already in it
export function openStoryWith(file, music = null) {
  state.pendingCreate = { kind: 'story', files: [file], music };
  if (location.hash === '#/create/story') window.dispatchEvent(new Event('create-files'));
  else go('#/create/story');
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
    openEditor(files, p.music);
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
  function openEditor(files, music) {
    if (kind === 'story') storyEditor(screen, cleanups, files[0], showPicker, music);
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

// ---------- face tracking for lenses (MediaPipe Face Landmarker, loaded on first use) ----------
const MP_VER = '0.10.21';
let landmarkerPromise = null;
function loadLandmarker() {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      const { FilesetResolver, FaceLandmarker } = await import(`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VER}/vision_bundle.mjs`);
      const files = await FilesetResolver.forVisionTasks(`https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VER}/wasm`);
      const opts = (delegate) => ({
        baseOptions: { modelAssetPath: 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task', delegate },
        runningMode: 'VIDEO', numFaces: 3,
      });
      try { return await FaceLandmarker.createFromOptions(files, opts('GPU')); }
      catch { return await FaceLandmarker.createFromOptions(files, opts('CPU')); }
    })();
    landmarkerPromise.catch(() => { landmarkerPromise = null; });
  }
  return landmarkerPromise;
}

// Lenses are drawn in a face-aligned frame: origin at an anchor point, x along the eye line, unit = eye distance
function heartPath(ctx, s) {
  ctx.beginPath();
  ctx.moveTo(0, s * 0.35);
  ctx.bezierCurveTo(-s * 0.9, -s * 0.25, -s * 0.45, -s * 0.95, 0, -s * 0.45);
  ctx.bezierCurveTo(s * 0.45, -s * 0.95, s * 0.9, -s * 0.25, 0, s * 0.35);
  ctx.closePath();
}
function sparkle(ctx, x, y, r) {
  ctx.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4, rr = i % 2 ? r * 0.3 : r;
    ctx.lineTo(x + Math.cos(a) * rr, y + Math.sin(a) * rr);
  }
  ctx.closePath(); ctx.fill();
}
const LENSES = {
  glasses: {
    label: 'Shades',
    draw(ctx, f) {
      const { d } = f;
      ctx.save(); ctx.translate(f.mid.x, f.mid.y); ctx.rotate(f.angle);
      const w = d * 0.78, hgt = d * 0.52, gap = d * 0.5;
      for (const sx of [-1, 1]) {
        const g = ctx.createLinearGradient(0, -hgt / 2, 0, hgt / 2);
        g.addColorStop(0, '#1d1d24'); g.addColorStop(1, '#3b3b48');
        ctx.fillStyle = g; ctx.strokeStyle = '#0c0c10'; ctx.lineWidth = d * 0.06;
        ctx.beginPath(); ctx.roundRect(sx * gap - w / 2, -hgt / 2, w, hgt, hgt * 0.45); ctx.fill(); ctx.stroke();
        ctx.strokeStyle = 'rgba(255,255,255,.35)'; ctx.lineWidth = d * 0.035;
        ctx.beginPath(); ctx.moveTo(sx * gap - w * 0.3, -hgt * 0.22); ctx.lineTo(sx * gap - w * 0.05, -hgt * 0.32); ctx.stroke();
      }
      ctx.strokeStyle = '#0c0c10'; ctx.lineWidth = d * 0.07;
      ctx.beginPath(); ctx.moveTo(-gap + w / 2, -hgt * 0.15); ctx.quadraticCurveTo(0, -hgt * 0.4, gap - w / 2, -hgt * 0.15); ctx.stroke();
      ctx.restore();
    },
  },
  crown: {
    label: 'Crown',
    draw(ctx, f) {
      const { d } = f;
      ctx.save(); ctx.translate(f.top.x, f.top.y); ctx.rotate(f.angle); ctx.translate(0, -d * 0.18);
      const w = d * 1.5, hgt = d * 0.8;
      const g = ctx.createLinearGradient(0, -hgt, 0, 0);
      g.addColorStop(0, '#ffe27a'); g.addColorStop(1, '#d99a1c');
      ctx.fillStyle = g; ctx.strokeStyle = '#a86b0c'; ctx.lineWidth = d * 0.04;
      ctx.beginPath();
      ctx.moveTo(-w / 2, 0); ctx.lineTo(-w / 2, -hgt * 0.75); ctx.lineTo(-w / 4, -hgt * 0.35); ctx.lineTo(0, -hgt);
      ctx.lineTo(w / 4, -hgt * 0.35); ctx.lineTo(w / 2, -hgt * 0.75); ctx.lineTo(w / 2, 0); ctx.closePath();
      ctx.fill(); ctx.stroke();
      [[-w / 2, -hgt * 0.75, '#e0245e'], [0, -hgt, '#2f80ed'], [w / 2, -hgt * 0.75, '#2fbf71']].forEach(([x, y, c]) => {
        ctx.fillStyle = c; ctx.beginPath(); ctx.arc(x, y, d * 0.09, 0, 7); ctx.fill();
      });
      ctx.fillStyle = '#e0245e'; ctx.beginPath(); ctx.arc(0, -hgt * 0.25, d * 0.1, 0, 7); ctx.fill();
      ctx.restore();
    },
  },
  puppy: {
    label: 'Puppy',
    draw(ctx, f) {
      const { d } = f;
      ctx.save(); ctx.translate(f.top.x, f.top.y); ctx.rotate(f.angle);
      for (const sx of [-1, 1]) {
        ctx.save(); ctx.translate(sx * d * 0.95, -d * 0.15); ctx.rotate(sx * 0.35);
        ctx.fillStyle = '#7a4a2a'; ctx.beginPath(); ctx.ellipse(0, d * 0.35, d * 0.32, d * 0.7, 0, 0, 7); ctx.fill();
        ctx.fillStyle = '#5b341b'; ctx.beginPath(); ctx.ellipse(0, d * 0.45, d * 0.18, d * 0.48, 0, 0, 7); ctx.fill();
        ctx.restore();
      }
      ctx.restore();
      ctx.save(); ctx.translate(f.nose.x, f.nose.y); ctx.rotate(f.angle);
      ctx.fillStyle = '#1a1a1a'; ctx.beginPath(); ctx.ellipse(0, 0, d * 0.28, d * 0.2, 0, 0, 7); ctx.fill();
      ctx.fillStyle = 'rgba(255,255,255,.45)'; ctx.beginPath(); ctx.ellipse(-d * 0.08, -d * 0.07, d * 0.07, d * 0.04, 0, 0, 7); ctx.fill();
      ctx.restore();
      if (f.mouthOpen > 0.22) {
        ctx.save(); ctx.translate(f.lowerLip.x, f.lowerLip.y); ctx.rotate(f.angle);
        const len = d * Math.min(0.9, 0.3 + f.mouthOpen * 1.4);
        ctx.fillStyle = '#f06b8a'; ctx.beginPath(); ctx.roundRect(-d * 0.2, -d * 0.05, d * 0.4, len, d * 0.2); ctx.fill();
        ctx.strokeStyle = '#d24d6e'; ctx.lineWidth = d * 0.03; ctx.beginPath(); ctx.moveTo(0, d * 0.02); ctx.lineTo(0, len * 0.7); ctx.stroke();
        ctx.restore();
      }
    },
  },
  cat: {
    label: 'Cat',
    draw(ctx, f) {
      const { d } = f;
      ctx.save(); ctx.translate(f.top.x, f.top.y); ctx.rotate(f.angle);
      for (const sx of [-1, 1]) {
        ctx.save(); ctx.translate(sx * d * 0.75, -d * 0.35);
        ctx.fillStyle = '#2b2b33'; ctx.beginPath(); ctx.moveTo(-d * 0.38, 0); ctx.lineTo(sx * d * 0.12, -d * 0.85); ctx.lineTo(d * 0.38, 0); ctx.closePath(); ctx.fill();
        ctx.fillStyle = '#f4a3b8'; ctx.beginPath(); ctx.moveTo(-d * 0.2, -d * 0.05); ctx.lineTo(sx * d * 0.08, -d * 0.6); ctx.lineTo(d * 0.2, -d * 0.05); ctx.closePath(); ctx.fill();
        ctx.restore();
      }
      ctx.restore();
      ctx.save(); ctx.translate(f.nose.x, f.nose.y); ctx.rotate(f.angle);
      ctx.fillStyle = '#f48aa6'; ctx.beginPath(); ctx.moveTo(-d * 0.13, -d * 0.05); ctx.lineTo(d * 0.13, -d * 0.05); ctx.lineTo(0, d * 0.1); ctx.closePath(); ctx.fill();
      ctx.strokeStyle = 'rgba(30,30,30,.85)'; ctx.lineWidth = d * 0.025; ctx.lineCap = 'round';
      for (const sx of [-1, 1]) for (const k of [-1, 0, 1]) {
        ctx.beginPath(); ctx.moveTo(sx * d * 0.3, d * 0.12 + k * d * 0.08); ctx.lineTo(sx * d * 1.0, d * 0.05 + k * d * 0.2); ctx.stroke();
      }
      ctx.restore();
    },
  },
  blush: {
    label: 'Blush',
    draw(ctx, f) {
      const { d } = f;
      for (const c of [f.cheekL, f.cheekR]) {
        const g = ctx.createRadialGradient(c.x, c.y, 0, c.x, c.y, d * 0.45);
        g.addColorStop(0, 'rgba(255,105,140,.55)'); g.addColorStop(1, 'rgba(255,105,140,0)');
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(c.x, c.y, d * 0.45, 0, 7); ctx.fill();
      }
      ctx.save(); ctx.translate(f.top.x, f.top.y); ctx.rotate(f.angle);
      ctx.fillStyle = 'rgba(255,255,255,.9)';
      sparkle(ctx, -d * 0.9, d * 0.1, d * 0.14); sparkle(ctx, d * 1.0, -d * 0.05, d * 0.11); sparkle(ctx, d * 0.6, -d * 0.45, d * 0.08);
      ctx.restore();
    },
  },
  hearts: {
    label: 'Hearts',
    draw(ctx, f) {
      const { d } = f;
      for (const e of [f.eyeL, f.eyeR]) {
        ctx.save(); ctx.translate(e.x, e.y); ctx.rotate(f.angle);
        ctx.fillStyle = '#e0245e'; heartPath(ctx, d * 0.42); ctx.fill();
        ctx.strokeStyle = '#fff'; ctx.lineWidth = d * 0.03; ctx.stroke();
        ctx.restore();
      }
    },
  },
  mustache: {
    label: 'Moustache',
    draw(ctx, f) {
      const { d } = f;
      ctx.save(); ctx.translate(f.lip.x, f.lip.y); ctx.rotate(f.angle); ctx.translate(0, -d * 0.12);
      ctx.fillStyle = '#2a1b12';
      for (const sx of [-1, 1]) {
        ctx.beginPath(); ctx.moveTo(0, -d * 0.02);
        ctx.bezierCurveTo(sx * d * 0.25, -d * 0.2, sx * d * 0.55, -d * 0.12, sx * d * 0.62, d * 0.02);
        ctx.bezierCurveTo(sx * d * 0.7, -d * 0.12, sx * d * 0.82, -d * 0.08, sx * d * 0.78, -d * 0.2);
        ctx.bezierCurveTo(sx * d * 0.92, -d * 0.02, sx * d * 0.6, d * 0.14, sx * d * 0.35, d * 0.08);
        ctx.bezierCurveTo(sx * d * 0.2, d * 0.05, sx * d * 0.08, d * 0.05, 0, d * 0.06);
        ctx.closePath(); ctx.fill();
      }
      ctx.restore();
    },
  },
};
const LENS_ICON = {
  glasses: '<rect x="2" y="9" width="8" height="6" rx="3" fill="#222"/><rect x="14" y="9" width="8" height="6" rx="3" fill="#222"/><path d="M10 11c1-1 3-1 4 0" stroke="#222" stroke-width="1.6" fill="none"/>',
  crown: '<path d="M3 18V8l4.5 4L12 5l4.5 7L21 8v10z" fill="#f2b632" stroke="#a86b0c" stroke-width="1"/><circle cx="12" cy="14" r="1.6" fill="#e0245e"/>',
  puppy: '<ellipse cx="5.5" cy="11" rx="3" ry="6" fill="#7a4a2a"/><ellipse cx="18.5" cy="11" rx="3" ry="6" fill="#7a4a2a"/><ellipse cx="12" cy="15" rx="3" ry="2.2" fill="#1a1a1a"/>',
  cat: '<path d="M3 13 6 3l5 6zM21 13 18 3l-5 6z" fill="#2b2b33"/><path d="M10 15h4l-2 2.5z" fill="#f48aa6"/><path d="M4 17h5M4 19.5l5-1M15 17h5M15 18.5l5 1" stroke="#333" stroke-width="1"/>',
  blush: '<circle cx="7" cy="14" r="4" fill="#ff8aa6" opacity=".7"/><circle cx="17" cy="14" r="4" fill="#ff8aa6" opacity=".7"/><path d="M12 3l1 2.5 2.5 1-2.5 1L12 10l-1-2.5-2.5-1 2.5-1z" fill="#f5c542"/>',
  hearts: '<path d="M7 15s-4.5-2.8-5.5-5.6C.7 7.2 2.2 5 4.3 5 5.5 5 6.4 5.7 7 6.8 7.6 5.7 8.5 5 9.7 5c2.1 0 3.6 2.2 2.8 4.4C11.5 12.2 7 15 7 15z" fill="#e0245e"/><path d="M17 19s-4.5-2.8-5.5-5.6C10.7 11.2 12.2 9 14.3 9c1.2 0 2.1.7 2.7 1.8.6-1.1 1.5-1.8 2.7-1.8 2.1 0 3.6 2.2 2.8 4.4C21.5 16.2 17 19 17 19z" fill="#e0245e"/>',
  mustache: '<path d="M12 11c-2-2.5-6-3-8 0 1.5 0 2 .5 2.5 1.5C8 14.5 10.5 13.5 12 12.5c1.5 1 4 2 5.5 0 .5-1 1-1.5 2.5-1.5-2-3-6-2.5-8 0z" fill="#2a1b12"/>',
};
function faceFrame(lm, map) {
  const P = (i) => map(lm[i]);
  let a = P(33), b = P(263);
  if (a.x > b.x) [a, b] = [b, a];
  const eyeL = lm.length > 473 ? P(468) : P(159), eyeR = lm.length > 473 ? P(473) : P(386);
  const [eL, eR] = eyeL.x < eyeR.x ? [eyeL, eyeR] : [eyeR, eyeL];
  const d = Math.hypot(b.x - a.x, b.y - a.y);
  const lipTop = P(13), lipBottom = P(14);
  return {
    d, angle: Math.atan2(b.y - a.y, b.x - a.x),
    mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, eyeL: eL, eyeR: eR,
    top: P(10), nose: P(4), lip: P(0), lowerLip: lipBottom,
    cheekL: P(205), cheekR: P(425),
    mouthOpen: Math.hypot(lipBottom.x - lipTop.x, lipBottom.y - lipTop.y) / d,
  };
}

// ---------- in-app camera ----------
export function openCamera(mode = 'both') {
  return new Promise(async (resolve) => {
    let facing = 'user', stream = null, track = null, recorder = null, recStart = 0, recTimer = null, raf = 0;
    let current = mode === 'video' ? 'video' : 'photo';
    let flash = false, timerSec = 0, grid = false, zoom = 1, hwZoom = null, landmarker = null, lensLoading = false;
    const OPTIONS = [{ id: 'none', kind: 'none', label: 'Normal' },
      ...Object.keys(LENSES).map(k => ({ id: k, kind: 'lens', label: LENSES[k].label })),
      ...Object.keys(FILTERS).filter(k => k !== 'normal').map(k => ({ id: k, kind: 'color', label: FILTERS[k].label }))];
    let active = OPTIONS[0];

    const video = h('video', { playsinline: true, autoplay: true }); video.muted = true;
    const canvas = h('canvas', { class: 'cam-canvas' });
    const ctx = canvas.getContext('2d');
    // Bake colour filters into the frames where the browser supports canvas filters (so videos keep them too)
    const canBake = (() => { try { ctx.filter = 'blur(1px)'; const ok = ctx.filter === 'blur(1px)'; ctx.filter = 'none'; return ok; } catch { return false; } })();
    const gridEl = h('div', { class: 'cam-grid', hidden: true }, h('i'), h('i'), h('i'), h('i'));
    const flashEl = h('div', { class: 'cam-flash', hidden: true });
    const countEl = h('div', { class: 'cam-count', hidden: true });
    const timeEl = h('span', { class: 'cam-time', hidden: true });
    const lensNote = h('div', { class: 'cam-note', hidden: true });
    const zoomLabel = h('span', { class: 'cam-zoom-label' }, '1.0x');
    const zoomInput = h('input', { type: 'range', min: 1, max: 5, step: 0.1, value: 1, class: 'cam-zoom-range', 'aria-label': 'Zoom' });
    const flashBtn = h('button', { class: 'cam-set', 'aria-label': 'Flash' });
    const timerBtn = h('button', { class: 'cam-set', 'aria-label': 'Timer' });
    const gridBtn = h('button', { class: 'cam-set', 'aria-label': 'Grid' });
    const modes = h('div', { class: 'cam-modes' });
    const carousel = h('div', { class: 'cam-carousel' });
    const shutter = h('button', { class: 'cam-shutter', 'aria-label': 'Capture' });
    const overlay = h('div', { class: 'cam' },
      h('div', { class: 'cam-view' }, canvas, gridEl, countEl, lensNote),
      flashEl, timeEl,
      h('div', { class: 'cam-top' },
        h('button', { class: 'cam-set', 'aria-label': 'Close camera', onclick: () => done(null) }, icon('x', 26)),
        h('span', { class: 'grow' }),
        flashBtn, timerBtn, gridBtn,
        h('button', { class: 'cam-set', 'aria-label': 'Switch camera', onclick: flip }, icon('flip', 24))),
      h('div', { class: 'cam-zoom' },
        h('button', { class: 'cam-zoom-btn', 'aria-label': 'Zoom in', onclick: () => setZoom(zoom + 0.5) }, icon('add', 18)),
        zoomInput,
        h('button', { class: 'cam-zoom-btn', 'aria-label': 'Zoom out', onclick: () => setZoom(zoom - 0.5) }, icon('minus', 18)),
        zoomLabel),
      h('div', { class: 'cam-bottom' },
        h('div', { class: 'cam-carousel-wrap' }, carousel, shutter),
        h('div', { class: 'cam-active-label' }),
        modes));
    document.body.append(overlay);
    const activeLabel = overlay.querySelector('.cam-active-label');

    function drawSettings() {
      flashBtn.replaceChildren(icon(flash ? 'flash' : 'flashOff', 24));
      flashBtn.classList.toggle('on', flash);
      timerBtn.replaceChildren(icon('timer', 24), timerSec ? h('span', { class: 'cam-badge' }, timerSec + 's') : '');
      timerBtn.classList.toggle('on', !!timerSec);
      gridBtn.replaceChildren(icon('grid', 22)); gridBtn.classList.toggle('on', grid);
      gridEl.hidden = !grid;
    }
    flashBtn.onclick = () => { flash = !flash; applyTorch(); drawSettings(); };
    timerBtn.onclick = () => { timerSec = timerSec === 0 ? 3 : timerSec === 3 ? 10 : 0; drawSettings(); };
    gridBtn.onclick = () => { grid = !grid; drawSettings(); };
    drawSettings();

    function drawModes() {
      const opts = mode === 'both' ? ['photo', 'video'] : [mode];
      modes.replaceChildren(...opts.map(m => h('button', { class: current === m ? 'on' : '', onclick: () => { if (!recorder) { current = m; drawModes(); } } }, m === 'photo' ? 'Photo' : 'Video')));
      shutter.classList.toggle('video', current === 'video');
    }
    drawModes();

    // filter / lens carousel: the item under the shutter is active
    OPTIONS.forEach((o, i) => {
      let face;
      if (o.kind === 'lens') face = h('span', { class: 'cam-opt-face', html: `<svg viewBox="0 0 24 24" width="30" height="30">${LENS_ICON[o.id]}</svg>` });
      else { face = h('span', { class: 'cam-opt-face swatch' }); face.style.filter = o.kind === 'color' ? filterCss(o.id) : 'none'; }
      carousel.append(h('button', { class: 'cam-opt', 'data-i': i, 'aria-label': o.label, onclick: (e) => {
        if (active === o) return capture();
        e.currentTarget.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
      } }, face));
    });
    let scrollT;
    carousel.addEventListener('scroll', () => {
      clearTimeout(scrollT);
      scrollT = setTimeout(() => {
        const r = carousel.getBoundingClientRect(), mid = r.left + r.width / 2;
        let best = null, bd = 1e9;
        carousel.querySelectorAll('.cam-opt').forEach(b => { const br = b.getBoundingClientRect(), dd = Math.abs(br.left + br.width / 2 - mid); if (dd < bd) { bd = dd; best = b; } });
        if (best) setActive(OPTIONS[+best.dataset.i]);
      }, 90);
    }, { passive: true });
    function setActive(o) {
      if (active === o) return;
      active = o;
      carousel.querySelectorAll('.cam-opt').forEach(b => b.classList.toggle('on', OPTIONS[+b.dataset.i] === o));
      activeLabel.textContent = o.id === 'none' ? '' : o.label;
      canvas.style.filter = o.kind === 'color' && !canBake ? filterCss(o.id) : 'none';
      if (o.kind === 'lens' && !landmarker && !lensLoading) {
        lensLoading = true; lensNote.hidden = false; lensNote.textContent = 'Loading face tracking...';
        loadLandmarker().then(l => { landmarker = l; lensNote.hidden = true; })
          .catch(() => { lensNote.textContent = 'Face lenses could not load. Check your connection.'; })
          .finally(() => { lensLoading = false; });
      }
    }
    carousel.querySelector('.cam-opt').classList.add('on');

    // zoom: hardware when the camera supports it, otherwise crop the frame
    function setZoom(z) {
      zoom = Math.min(+zoomInput.max, Math.max(1, Math.round(z * 10) / 10));
      zoomInput.value = zoom; zoomLabel.textContent = zoom.toFixed(1) + 'x';
      if (hwZoom) track.applyConstraints({ advanced: [{ zoom: Math.min(hwZoom.max, hwZoom.min * zoom) }] }).catch(() => {});
    }
    zoomInput.oninput = () => setZoom(+zoomInput.value);
    const pinch = new Map(); let pinchStart = 0, zoomStart = 1;
    const view = overlay.querySelector('.cam-view');
    view.addEventListener('pointerdown', e => { pinch.set(e.pointerId, e); if (pinch.size === 2) { const [a, b] = [...pinch.values()]; pinchStart = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); zoomStart = zoom; } });
    view.addEventListener('pointermove', e => { if (!pinch.has(e.pointerId)) return; pinch.set(e.pointerId, e); if (pinch.size === 2) { const [a, b] = [...pinch.values()]; setZoom(zoomStart * Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) / (pinchStart || 1)); } });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(t => view.addEventListener(t, e => pinch.delete(e.pointerId)));
    view.addEventListener('wheel', e => { e.preventDefault(); setZoom(zoom + (e.deltaY < 0 ? 0.2 : -0.2)); }, { passive: false });

    function applyTorch() {
      const caps = track?.getCapabilities?.() || {};
      if (caps.torch) track.applyConstraints({ advanced: [{ torch: flash && facing === 'environment' }] }).catch(() => {});
    }

    async function start() {
      cancelAnimationFrame(raf);
      stream?.getTracks().forEach(t => t.stop());
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: mode !== 'photo' });
      } catch {
        try { stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: facing } }); }
        catch { toast('Camera not available. Allow camera access in your browser settings.', 'error'); return done(null); }
      }
      track = stream.getVideoTracks()[0];
      const caps = track.getCapabilities?.() || {};
      hwZoom = caps.zoom && caps.zoom.max > caps.zoom.min ? caps.zoom : null;
      zoomInput.max = hwZoom ? Math.min(10, Math.max(2, hwZoom.max / hwZoom.min)) : 5;
      setZoom(1); applyTorch();
      video.srcObject = stream;
      await video.play().catch(() => {});
      loop();
    }
    function flip() { if (recorder) return; facing = facing === 'user' ? 'environment' : 'user'; start(); }

    // render loop: camera frame (+ digital zoom, mirror) and face lenses into the canvas
    function loop() {
      raf = requestAnimationFrame(loop);
      const vw = video.videoWidth, vh = video.videoHeight;
      if (!vw) return;
      if (canvas.width !== vw || canvas.height !== vh) { canvas.width = vw; canvas.height = vh; }
      const dz = hwZoom ? 1 : zoom, sw = vw / dz, sh = vh / dz, sx = (vw - sw) / 2, sy = (vh - sh) / 2;
      const mirror = facing === 'user';
      ctx.save();
      if (mirror) { ctx.translate(vw, 0); ctx.scale(-1, 1); }
      if (canBake && active.kind === 'color') ctx.filter = filterCss(active.id);
      ctx.drawImage(video, sx, sy, sw, sh, 0, 0, vw, vh);
      ctx.restore();
      if (active.kind === 'lens' && landmarker) {
        let res;
        try { res = landmarker.detectForVideo(video, performance.now()); } catch { return; }
        const map = (p) => { let x = (p.x * vw - sx) / sw * vw; const y = (p.y * vh - sy) / sh * vh; if (mirror) x = vw - x; return { x, y }; };
        for (const lm of res.faceLandmarks || []) LENSES[active.id].draw(ctx, faceFrame(lm, map));
      }
    }

    function done(file) {
      cancelAnimationFrame(raf);
      clearInterval(recTimer);
      try { recorder?.state === 'recording' && recorder.stop(); } catch {}
      if (flash) { flash = false; applyTorch(); }
      stream?.getTracks().forEach(t => t.stop());
      overlay.remove();
      // If the filter could not be baked in, hand it to the editor so it is applied there
      if (file) file.cameraFilter = active.kind === 'color' && !canBake ? active.id : 'normal';
      resolve(file);
    }
    async function countdown() {
      for (let s = timerSec; s > 0; s--) {
        countEl.hidden = false; countEl.textContent = s;
        await new Promise(r => setTimeout(r, 1000));
      }
      countEl.hidden = true;
    }
    let busyCap = false;
    async function capture() {
      if (!stream || busyCap) return;
      if (current === 'video' && recorder) return recorder.stop();
      busyCap = true;
      if (timerSec) await countdown();
      if (current === 'photo') {
        if (flash && facing === 'user') { flashEl.hidden = false; await new Promise(r => setTimeout(r, 350)); }
        const blob = await canvasBlob(canvas, 'image/jpeg', 0.92);
        flashEl.hidden = true; busyCap = false;
        return done(new File([blob], 'camera.jpg', { type: 'image/jpeg' }));
      }
      if (!window.MediaRecorder) { busyCap = false; return toast('Video recording is not supported in this browser', 'error'); }
      const out = canvas.captureStream(30);
      stream.getAudioTracks().forEach(t => out.addTrack(t));
      const type = ['video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm'].find(t => MediaRecorder.isTypeSupported(t)) || '';
      recorder = new MediaRecorder(out, type ? { mimeType: type, videoBitsPerSecond: 5_000_000 } : undefined);
      const chunks = [];
      recorder.ondataavailable = e => e.data.size && chunks.push(e.data);
      recorder.onstop = () => {
        const t = (recorder.mimeType || 'video/webm').split(';')[0];
        done(new File([new Blob(chunks, { type: t })], 'camera.' + (t === 'video/mp4' ? 'mp4' : 'webm'), { type: t }));
      };
      recorder.start(250); recStart = Date.now();
      shutter.classList.add('recording'); timeEl.hidden = false; busyCap = false;
      recTimer = setInterval(() => {
        const s = Math.floor((Date.now() - recStart) / 1000);
        timeEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
        if (s >= 60) recorder.stop();
      }, 250);
    }
    shutter.onclick = capture;
    start();
  });
}

// ---------- post / reel editor ----------
function postEditor(screen, cleanups, kind, files, back) {
  const items = files.slice(0, 10).map(f => ({ file: f, type: kindOf(f), filter: f.cameraFilter || 'normal', url: URL.createObjectURL(f) }));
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

function storyEditor(screen, cleanups, file, back, presetMusic = null) {
  const baseType = kindOf(file);
  const baseUrl = URL.createObjectURL(file);
  const extraUrls = [];
  cleanups.push(() => { URL.revokeObjectURL(baseUrl); extraUrls.forEach(u => URL.revokeObjectURL(u)); });
  let filter = file.cameraFilter || 'normal', items = [], strokes = [], selected = null, music = null, drawing = false;
  let pen = { color: '#ffffff', width: 0.012 };

  const base = baseType === 'video'
    ? h('video', { class: 'se-base', src: baseUrl, playsinline: true, autoplay: true, loop: true })
    : h('img', { class: 'se-base', src: baseUrl, alt: '' });
  if (baseType === 'video') base.muted = true;
  base.style.filter = filterCss(filter);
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
    setMusic(f, title);
  };
  function setMusic(f, title) {
    if (music) removeItem(music.item);
    const p = pillSvg(title.slice(0, 40), { icon: '<path d="M12 27V8l17-3v17"/><circle cx="8" cy="27" r="4"/><circle cx="25" cy="22" r="4"/>' });
    const item = addItem({ type: 'sticker', src: svgUrl(p.svg), w: Math.min(0.8, p.w / 600), ratio: p.h / p.w, isMusic: true });
    music = { file: f, title, item, audio: new Audio(URL.createObjectURL(f)) };
    extraUrls.push(music.audio.src);
    music.audio.loop = true; music.audio.play().catch(() => {});
  }
  cleanups.push(() => music?.audio.pause());

  Object.entries(FILTERS).forEach(([k, f]) => {
    const thumb = baseType === 'image' ? h('img', { src: baseUrl, alt: '' }) : h('video', { src: baseUrl + '#t=0.1', muted: true, preload: 'metadata' });
    thumb.style.filter = filterCss(k);
    filterRow.append(h('button', { class: 'se-filter' + (k === filter ? ' on' : ''), 'data-k': k, onclick: () => {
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
      go('#/feed');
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
  if (presetMusic) { player.pause(); requestAnimationFrame(() => setMusic(presetMusic.file, presetMusic.title)); }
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
