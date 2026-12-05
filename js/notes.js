// Notes: composer, inbox row, viewers, emoji reactions, replies.
import { sb, state, h, icon, go, toast, fail, modal, confirmDialog, busy, timeAgo, avatar, mediaEl, mediaUrl,
  signUrls, uploadFile, createRecorder } from './core.js';
import { openCamera, filteredPhoto, manageCloseFriends } from './create.js';

export const REACTIONS = ['❤️', '😂', '😮', '😢', '😍', '🔥', '👏', '😡'];

// ---------- simple audio player (no download / speed menu) ----------
const fmt = (t) => !isFinite(t) ? '0:00' : `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
let playing = null; // only one note audio plays at a time
export function notePlayer(srcOrPath, { isPath = false, compact = false } = {}) {
  const audio = new Audio();
  audio.preload = 'metadata';
  const btn = h('button', { type: 'button', class: 'np-btn', 'aria-label': 'Play' }, icon('play', 16));
  const fill = h('i', { class: 'np-fill' });
  const bar = h('div', { class: 'np-bar', role: 'slider', 'aria-label': 'Position', tabindex: '0' }, fill);
  const time = h('span', { class: 'np-time' }, '0:00');
  const el = h('div', { class: 'np' + (compact ? ' compact' : '') }, btn, bar, time);
  el.addEventListener('contextmenu', e => e.preventDefault());
  let ready = !isPath;
  if (!isPath) audio.src = srcOrPath;
  const draw = () => {
    btn.replaceChildren(icon(audio.paused ? 'play' : 'pause', 16));
    btn.setAttribute('aria-label', audio.paused ? 'Play' : 'Pause');
    fill.style.width = (audio.duration ? (audio.currentTime / audio.duration) * 100 : 0) + '%';
    time.textContent = audio.currentTime > 0 ? fmt(audio.currentTime) : fmt(audio.duration);
  };
  ['play', 'pause', 'timeupdate', 'loadedmetadata', 'ended'].forEach(ev => audio.addEventListener(ev, draw));
  audio.addEventListener('ended', () => { audio.currentTime = 0; draw(); });
  btn.onclick = async () => {
    try {
      if (!ready) { audio.src = await mediaUrl(srcOrPath); ready = true; }
      if (audio.paused) { if (playing && playing !== audio) playing.pause(); playing = audio; await audio.play(); }
      else audio.pause();
    } catch (e) { fail(e); }
  };
  const seek = (clientX) => {
    if (!audio.duration) return;
    const r = bar.getBoundingClientRect();
    audio.currentTime = Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * audio.duration;
  };
  bar.addEventListener('pointerdown', (e) => { seek(e.clientX); bar.setPointerCapture(e.pointerId); });
  bar.addEventListener('pointermove', (e) => { if (bar.hasPointerCapture(e.pointerId)) seek(e.clientX); });
  bar.addEventListener('keydown', (e) => {
    if (!audio.duration) return;
    if (e.key === 'ArrowRight') audio.currentTime = Math.min(audio.duration, audio.currentTime + 2);
    if (e.key === 'ArrowLeft') audio.currentTime = Math.max(0, audio.currentTime - 2);
  });
  if (isPath) mediaUrl(srcOrPath).then(u => { if (!ready) { audio.src = u; ready = true; } });
  window.addEventListener('hashchange', () => audio.pause(), { once: true });
  draw();
  return el;
}

// ---------- content ----------
export function noteContent(n, { big = true } = {}) {
  return h('div', { class: 'note-content' + (big ? ' big' : '') },
    n.body ? h('p', { class: 'note-text' }, n.body) : null,
    n.image_path ? mediaEl({ path: n.image_path, type: 'image' }, { cls: 'note-img' }) : null,
    n.audio_path ? h('div', { class: 'note-audio' }, h('span', { class: 'row gap-s small strong' }, icon(n.audio_title === 'Voice note' ? 'mic' : 'music', 16), n.audio_title || 'Audio'),
      notePlayer(n.audio_path, { isPath: true })) : null,
    n.location_name ? h('span', { class: 'note-loc' }, icon('pin', 14), n.location_name) : null);
}
function bubbleLabel(n) {
  if (n.body) return [n.body];
  if (n.audio_path) return [icon(n.audio_title === 'Voice note' ? 'mic' : 'music', 12), n.audio_title || 'Audio'];
  if (n.location_name) return [icon('pin', 12), n.location_name];
  return [icon('camera', 12), 'Photo'];
}

// ---------- inbox row ----------
export async function loadNotes(row) {
  const { data: fl } = await sb.from('follows').select('following_id').eq('follower_id', state.me.id).eq('status', 'accepted');
  const ids = [state.me.id, ...(fl || []).map(f => f.following_id)];
  const { data, error } = await sb.from('notes').select('*,profiles!notes_author_id_fkey(id,username,avatar_path)').in('author_id', ids)
    .gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false });
  if (error) return fail(error);
  await signUrls(data.map(n => n.profiles.avatar_path).concat(state.me.avatar_path));
  const mine = data.find(n => n.author_id === state.me.id);
  const myItem = h('button', { class: 'note-item', onclick: () => mine ? openMyNote(mine, () => loadNotes(row)) : go('#/create/note') },
    h('div', { class: 'thought' + (mine ? '' : ' empty') + (mine?.audience === 'close_friends' ? ' cf' : '') },
      h('span', { class: 'thought-text' }, ...(mine ? bubbleLabel(mine) : ['Share a thought...'])), h('i', { class: 'dot1' }), h('i', { class: 'dot2' })),
    avatar(state.me.avatar_path, 60), h('span', { class: 'small' }, 'Your note'));
  row.replaceChildren(myItem, ...data.filter(n => n.author_id !== state.me.id).map(n =>
    h('button', { class: 'note-item', onclick: () => openNote(n) },
      h('div', { class: 'note-bubble' + (n.audience === 'close_friends' ? ' cf' : '') }, ...bubbleLabel(n)),
      avatar(n.profiles.avatar_path, 60), h('span', { class: 'small ellipsis' }, n.profiles.username))));
}

// ---------- note viewer sheet ----------
function noteSheet(n, { cf, children }) {
  const close = () => { wrap.classList.add('closing'); setTimeout(() => wrap.remove(), 180); document.removeEventListener('keydown', onKey); };
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  window.addEventListener('hashchange', close, { once: true });
  const sheet = h('div', { class: 'nv-sheet' + (cf ? ' cf' : '') },
    h('button', { class: 'nv-close', 'aria-label': 'Close', onclick: close }, icon('x', 20)),
    ...children(close));
  const wrap = h('div', { class: 'nv-wrap', onclick: (e) => { if (e.target === wrap) close(); } }, sheet);
  document.body.append(wrap);
  return { close, wrap };
}
function noteStage(n, profile) {
  const label = n.body ? n.body
    : n.audio_path ? (n.audio_title || 'Audio') : n.location_name ? n.location_name : 'Photo';
  const cloudIcon = n.body ? null : icon(n.audio_path ? (n.audio_title === 'Voice note' ? 'mic' : 'music') : n.location_name ? 'pin' : 'camera', 16);
  return h('div', { class: 'nv-stage' },
    h('div', { class: 'thought nv-cloud' + (n.audience === 'close_friends' ? ' cf' : '') },
      h('p', { class: 'nv-cloud-text' + (n.body && n.body.length > 34 ? ' long' : '') }, cloudIcon, label),
      h('i', { class: 'dot1' }), h('i', { class: 'dot2' })),
    h('div', { class: 'nv-avatar' + (n.audience === 'close_friends' ? ' cf' : '') }, avatar(profile.avatar_path, 92)),
    n.image_path ? h('div', { class: 'nv-polaroid' }, mediaEl({ path: n.image_path, type: 'image' }, { cls: 'nv-photo' })) : null,
    n.audio_path ? h('div', { class: 'nv-audio' },
      n.body ? h('span', { class: 'nv-audio-title' }, icon(n.audio_title === 'Voice note' ? 'mic' : 'music', 14), n.audio_title || 'Audio') : null,
      notePlayer(n.audio_path, { isPath: true })) : null,
    n.location_name ? h('span', { class: 'nv-loc' }, icon('pin', 14), n.location_name) : null);
}

// ---------- someone else's note: react + reply ----------
export async function openNote(n) {
  const bar = h('div', { class: 'nv-reacts' });
  let mine = null;
  const drawBar = () => bar.replaceChildren(...REACTIONS.map(e => h('button', {
    class: 'react' + (mine === e ? ' on' : ''), 'aria-label': 'React ' + e,
    onclick: async () => {
      const prev = mine;
      mine = prev === e ? null : e; drawBar();
      if (mine) { const b = bar.querySelector('.react.on'); b?.classList.add('pop'); }
      const q = mine === null ? sb.from('note_reactions').delete().eq('note_id', n.id).eq('user_id', state.me.id)
        : prev ? sb.from('note_reactions').update({ emoji: e }).eq('note_id', n.id).eq('user_id', state.me.id)
        : sb.from('note_reactions').insert({ note_id: n.id, emoji: e });
      const { error } = await q;
      if (error) { mine = prev; drawBar(); return fail(error); }
      if (mine) toast('Reaction sent');
    } }, e)));
  drawBar();
  sb.from('note_reactions').select('emoji').eq('note_id', n.id).eq('user_id', state.me.id).maybeSingle()
    .then(({ data }) => { mine = data?.emoji || null; drawBar(); });

  const input = h('input', { class: 'nv-input', placeholder: 'Reply to ' + n.profiles.username + '...', maxlength: 500 });
  const send = h('button', { class: 'nv-send', type: 'submit', 'aria-label': 'Send reply' }, icon('send', 18));
  const form = h('form', { class: 'nv-reply' }, input, send);
  const s = noteSheet(n, { cf: n.audience === 'close_friends', children: (close) => [
    h('div', { class: 'nv-head' },
      h('a', { href: '#/u/' + n.profiles.username, class: 'strong', onclick: close }, n.profiles.username),
      h('span', { class: 'muted small' }, timeAgo(n.created_at)),
      n.audience === 'close_friends' ? h('span', { class: 'cf-tag' }, icon('star', 11), 'Close friends') : null),
    noteStage(n, n.profiles),
    h('div', { class: 'nv-actions' }, bar, form)] });
  form.onsubmit = async (e) => {
    e.preventDefault();
    const text = input.value.trim(); if (!text) return;
    send.disabled = true;
    const { data: conv, error } = await sb.rpc('start_direct', { p_other: n.author_id });
    if (error) { send.disabled = false; return fail(error); }
    const quoted = n.body ? `"${n.body}"` : n.audio_title ? `"${n.audio_title}"` : n.location_name ? `"${n.location_name}"` : 'your note';
    const { error: e2 } = await sb.from('messages').insert({ conversation_id: conv, body: `Replied to ${quoted}: ${text}` });
    send.disabled = false;
    if (e2) return fail(e2);
    s.close(); toast('Reply sent');
  };
}

// ---------- my note: who reacted, delete, replace ----------
export async function openMyNote(n, onChange) {
  const people = h('div', { class: 'nv-reactors' }, h('div', { class: 'spinner' }));
  const hours = Math.max(1, Math.round((new Date(n.expires_at) - Date.now()) / 3600000));
  noteSheet(n, { cf: n.audience === 'close_friends', children: (close) => [
    h('div', { class: 'nv-head' }, h('strong', {}, 'Your note'),
      h('span', { class: 'muted small' }, `${timeAgo(n.created_at)} · ${hours}h left`),
      n.audience === 'close_friends' ? h('span', { class: 'cf-tag' }, icon('star', 11), 'Close friends') : null),
    noteStage(n, state.me),
    h('div', { class: 'nv-actions' },
      h('div', { class: 'nv-section-title' }, 'Reactions'), people,
      h('div', { class: 'nv-buttons' },
        h('button', { class: 'btn ghost grow danger-text', onclick: async () => {
          if (!await confirmDialog('Delete your note?', 'Delete')) return;
          const { error } = await sb.from('notes').delete().eq('id', n.id);
          if (error) return fail(error);
          sb.storage.from('media').remove([n.image_path, n.audio_path].filter(Boolean));
          close(); toast('Note deleted'); onChange?.();
        } }, 'Delete'),
        h('button', { class: 'btn primary grow', onclick: () => { close(); go('#/create/note'); } }, 'New note')))] });
  const { data, error } = await sb.from('note_reactions').select('emoji, created_at, profiles!note_reactions_user_id_fkey(id,username,full_name,avatar_path)')
    .eq('note_id', n.id).order('created_at', { ascending: false });
  if (error) return fail(error);
  await signUrls(data.map(r => r.profiles.avatar_path));
  people.replaceChildren(...(data.length ? data.map(r => h('a', { class: 'nv-reactor', href: '#/u/' + r.profiles.username },
      h('div', { class: 'nv-reactor-av' }, avatar(r.profiles.avatar_path, 52), h('span', { class: 'nv-reactor-emoji' }, r.emoji)),
      h('span', { class: 'small ellipsis' }, r.profiles.username)))
    : [h('p', { class: 'muted center small nv-empty' }, 'No reactions yet. When people react, they show up here.')]));
}

// ---------- composer ----------
async function placeName() {
  const pos = await new Promise((res, rej) => {
    if (!navigator.geolocation) return rej(new Error('Location is not available on this device'));
    navigator.geolocation.getCurrentPosition(res, () => rej(new Error('Location permission was not given')), { timeout: 10000, maximumAge: 600000 });
  });
  const { latitude: lat, longitude: lon } = pos.coords;
  const lang = encodeURIComponent(navigator.language || 'en');
  const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}&accept-language=${lang}`);
  if (!r.ok) throw new Error('Could not find the place name');
  const j = await r.json();
  const a = j.address || {};
  return [a.city || a.town || a.village || a.municipality || a.county || a.state, a.country].filter(Boolean).join(', ');
}
function editText(title, value, placeholder) {
  return new Promise(resolve => {
    const input = h('input', { class: 'input', maxlength: 60, placeholder }); input.value = value || '';
    const form = h('form', { class: 'col gap' }, input, h('button', { class: 'btn primary block', type: 'submit' }, 'Done'));
    let answered = false;
    const m = modal(title, form, { onClose: () => { if (!answered) resolve(null); } });
    setTimeout(() => { input.focus(); input.select(); }, 50);
    form.onsubmit = (e) => { e.preventDefault(); if (!input.value.trim()) return; answered = true; m.close(); resolve(input.value.trim()); };
  });
}

export async function viewNoteComposer(root, cleanups) {
  document.body.classList.add('note-mode');
  cleanups.push(() => document.body.classList.remove('note-mode'));
  root.append(h('header', { class: 'page-head' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/inbox') }, icon('back', 26)),
    h('strong', { class: 'grow center' }, 'New note'), h('span', { style: 'width:38px' })));

  let photo = null, audio = null, location = null, closeOnly = false, recorder = null, recStart = 0, recTimer = null;
  const urls = [];
  cleanups.push(() => { urls.forEach(u => URL.revokeObjectURL(u)); recorder?.cancel(); clearInterval(recTimer); });

  const text = h('textarea', { class: 'thought-input', rows: 2, maxlength: 60, placeholder: 'Share a thought...' });
  const counter = h('span', { class: 'thought-count' }, '0/60');
  text.oninput = () => { counter.textContent = text.value.length + '/60'; };
  const attach = h('div', { class: 'note-attach' });
  const musicPick = h('input', { type: 'file', accept: 'audio/*', class: 'hidden' });
  const camBtn = h('button', { class: 'note-tool', 'aria-label': 'Take a photo', title: 'Take a photo' }, icon('camera', 20));
  const musicBtn = h('button', { class: 'note-tool', 'aria-label': 'Add music', title: 'Add music' }, icon('music', 20));
  const micBtn = h('button', { class: 'note-tool', 'aria-label': 'Record voice', title: 'Record voice' }, icon('mic', 20));
  const locBtn = h('button', { class: 'note-tool', 'aria-label': 'Share location', title: 'Share location' }, icon('pin', 20));
  const cfBtn = h('button', { class: 'cf-toggle' });
  const share = h('button', { class: 'btn primary block' }, 'Share note');

  function drawCf() {
    cfBtn.replaceChildren(h('span', { class: 'cf-dot' }, icon('star', 12)), 'Close friends');
    cfBtn.classList.toggle('on', closeOnly);
    cfBtn.setAttribute('aria-pressed', String(closeOnly));
  }
  cfBtn.onclick = async () => {
    if (!closeOnly) {
      const { count } = await sb.from('close_friends').select('friend_id', { count: 'exact', head: true }).eq('owner_id', state.me.id);
      if (!count) {
        await manageCloseFriends(true);
        const r = await sb.from('close_friends').select('friend_id', { count: 'exact', head: true }).eq('owner_id', state.me.id);
        if (!r.count) return;
      }
    }
    closeOnly = !closeOnly; drawCf();
  };
  drawCf();

  function chip(ic, label, onRemove, extra) {
    return h('div', { class: 'note-chip' }, icon(ic, 16), h('span', { class: 'ellipsis grow' }, label), extra || null,
      h('button', { class: 'icon-btn small', 'aria-label': 'Remove', onclick: onRemove }, icon('x', 14)));
  }
  function drawAttach() {
    attach.replaceChildren(...[
      photo ? h('div', { class: 'note-photo' }, h('img', { src: photo.url, alt: '' }),
        h('button', { class: 'icon-btn light remove', 'aria-label': 'Remove photo', onclick: () => { photo = null; drawAttach(); } }, icon('x', 14))) : null,
      audio ? chip(audio.voice ? 'mic' : 'music', audio.title, () => { audio = null; drawAttach(); },
        notePlayer(audio.url, { compact: true })) : null,
      location ? chip('pin', location, () => { location = null; drawAttach(); }) : null,
    ].filter(Boolean));
    camBtn.classList.toggle('on', !!photo); musicBtn.classList.toggle('on', !!audio && !audio.voice);
    micBtn.classList.toggle('on', !!audio?.voice); locBtn.classList.toggle('on', !!location);
  }

  camBtn.onclick = async () => {
    const f = await openCamera('photo');
    if (!f) return;
    const file = f.cameraFilter && f.cameraFilter !== 'normal' ? await filteredPhoto(f, f.cameraFilter) : f;
    const url = URL.createObjectURL(file); urls.push(url);
    photo = { file, url }; drawAttach();
  };
  musicBtn.onclick = () => musicPick.click();
  musicPick.onchange = async () => {
    const f = musicPick.files[0]; musicPick.value = '';
    if (!f) return;
    const title = await editText('Song name', f.name.replace(/\.[^.]+$/, '').slice(0, 60), 'Song - Artist');
    if (!title) return;
    const url = URL.createObjectURL(f); urls.push(url);
    audio = { file: f, url, title, voice: false }; drawAttach();
  };
  micBtn.onclick = async () => {
    try {
      if (!recorder) {
        recorder = await createRecorder(); recorder.start(); recStart = Date.now();
        micBtn.classList.add('recording'); micBtn.replaceChildren(icon('stop', 20), h('span', { class: 'rec-time' }, '0s'));
        recTimer = setInterval(() => {
          const s = Math.floor((Date.now() - recStart) / 1000);
          micBtn.querySelector('.rec-time').textContent = s + 's';
          if (s >= 30) micBtn.click();
        }, 250);
      } else {
        clearInterval(recTimer);
        const f = await recorder.stop(); recorder = null;
        micBtn.classList.remove('recording'); micBtn.replaceChildren(icon('mic', 20));
        if (Date.now() - recStart < 700) return;
        const url = URL.createObjectURL(f); urls.push(url);
        audio = { file: f, url, title: 'Voice note', voice: true }; drawAttach();
      }
    } catch (e) { recorder = null; clearInterval(recTimer); micBtn.classList.remove('recording'); micBtn.replaceChildren(icon('mic', 20)); fail(e); }
  };
  locBtn.onclick = async () => {
    locBtn.disabled = true;
    let guess = '';
    try { guess = await placeName(); } catch (e) { toast(e.message + '. Type the place instead.'); }
    locBtn.disabled = false;
    const name = await editText('Location', guess, 'City, country');
    if (name) { location = name.slice(0, 60); drawAttach(); }
  };

  share.onclick = async () => {
    if (!text.value.trim() && !photo && !audio && !location) return toast('Write something or add a photo, music, voice or location', 'error');
    const uploaded = [];
    try {
      busy(share, true, 'Sharing...');
      const row = { body: text.value.trim(), audience: closeOnly ? 'close_friends' : 'all', location_name: location };
      if (photo) { row.image_path = await uploadFile(photo.file); uploaded.push(row.image_path); }
      if (audio) { row.audio_path = await uploadFile(audio.file); row.audio_title = audio.title.slice(0, 80); uploaded.push(row.audio_path); }
      const { data: old } = await sb.from('notes').select('image_path,audio_path').eq('author_id', state.me.id);
      const { error } = await sb.from('notes').insert(row);
      if (error) throw error;
      const oldFiles = (old || []).flatMap(o => [o.image_path, o.audio_path]).filter(Boolean);
      if (oldFiles.length) sb.storage.from('media').remove(oldFiles);
      toast(closeOnly ? 'Note shared with close friends' : 'Note shared for 24 hours'); go('#/inbox');
    } catch (e) {
      if (uploaded.length) sb.storage.from('media').remove(uploaded);
      busy(share, false); fail(e);
    }
  };

  await signUrls([state.me.avatar_path]);
  root.append(h('div', { class: 'note-compose' },
    h('div', { class: 'thought big' }, text, counter, h('i', { class: 'dot1' }), h('i', { class: 'dot2' })),
    avatar(state.me.avatar_path, 96),
    attach,
    h('div', { class: 'note-tools' }, camBtn, musicBtn, micBtn, locBtn),
    cfBtn,
    h('p', { class: 'muted small center' }, 'Notes show at the top of Messages for 24 hours. A new note replaces the old one.'),
    share, musicPick));
  setTimeout(() => text.focus(), 100);
}
