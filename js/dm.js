// Direct messages: inbox tabs, notes row, chats, groups, requests, locked chats.
import { sb, state, h, icon, go, toast, fail, modal, confirmDialog, busy, timeAgo, clock,
  avatar, mediaEl, signUrls, uploadFile, kindOf, createRecorder, searchUsers, userRow, longPress } from './core.js';
import { loadNotes } from './notes.js';
import { startCall, callLabel } from './calls.js';
import { unseenMissedCount } from './calllog.js';
import { pinShareCard } from './pins.js';
import { push } from './push.js';
import { trackShareCard } from './music.js';
import { refreshBadges } from './app.js';

// ---------- locked chats PIN (full-screen keypad) ----------
// Shows a PIN pad. onSubmit(pin) returns an error message to stay open, or nothing to close.
function pinScreen({ title, subtitle, submitLabel = 'Continue', onSubmit }) {
  return new Promise((resolve) => {
    let value = '', busyNow = false;
    const dots = h('div', { class: 'pin-dots' });
    const msg = h('div', { class: 'pin-msg' });
    const titleEl = h('h2', { class: 'pin-title' }, title);
    const subEl = h('p', { class: 'pin-sub' }, subtitle);
    const goBtn = h('button', { class: 'pin-go', disabled: true }, submitLabel);
    const card = h('div', { class: 'pin-card' },
      h('div', { class: 'pin-lock' }, icon('lock', 30)), titleEl, subEl, dots, msg);
    const key = (label, fn, cls = '') => h('button', { class: 'pin-key ' + cls, type: 'button', onclick: fn }, label);
    const pad = h('div', { class: 'pin-pad' },
      ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => key(String(n), () => press(String(n)))),
      key('Cancel', () => close(null), 'small'), key('0', () => press('0')),
      key(icon('back', 22), () => press('del'), 'small'));
    const wrap = h('div', { class: 'pin-screen' }, card, pad, goBtn);
    document.body.append(wrap);
    const draw = () => {
      dots.replaceChildren(...Array.from({ length: Math.max(4, value.length) }, (_, i) => h('i', { class: i < value.length ? 'on' : '' })));
      goBtn.disabled = value.length < 4 || busyNow;
    };
    const press = (k) => {
      if (busyNow) return;
      msg.textContent = '';
      if (k === 'del') value = value.slice(0, -1);
      else if (value.length < 8) value += k;
      draw();
    };
    const onKey = (e) => {
      if (/^\d$/.test(e.key)) press(e.key);
      else if (e.key === 'Backspace') press('del');
      else if (e.key === 'Enter') submit();
      else if (e.key === 'Escape') close(null);
    };
    document.addEventListener('keydown', onKey);
    function close(result) { document.removeEventListener('keydown', onKey); wrap.remove(); resolve(result); }
    async function submit() {
      if (value.length < 4 || busyNow) return;
      busyNow = true; draw();
      const err = await onSubmit(value, { setText: (t, s) => { titleEl.textContent = t; subEl.textContent = s; } });
      busyNow = false;
      if (err === 'next') { value = ''; draw(); return; }
      if (err) { msg.textContent = err; value = ''; card.classList.add('shake'); navigator.vibrate?.(120); setTimeout(() => card.classList.remove('shake'), 400); draw(); return; }
      close(true);
    }
    goBtn.onclick = submit;
    window.addEventListener('hashchange', () => { if (wrap.isConnected) close(null); }, { once: true });
    draw();
  });
}

export async function unlockLocked() {
  if (state.lockUnlocked) return go('#/locked');
  const { data: hasPin, error } = await sb.rpc('has_lock_pin');
  if (error) return fail(error);
  if (!hasPin) return setPinDialog(true);
  const ok = await pinScreen({
    title: 'Locked chats', subtitle: 'Enter your PIN to open your hidden chats', submitLabel: 'Unlock',
    onSubmit: async (pin) => {
      const { data, error: err } = await sb.rpc('verify_lock_pin', { p_pin: pin });
      if (err) return err.message;
      return data ? null : 'Wrong PIN. Try again.';
    },
  });
  if (ok) { state.lockUnlocked = true; go('#/locked'); }
}

export async function setPinDialog(firstTime) {
  const { data: hasPin } = await sb.rpc('has_lock_pin');
  let step = hasPin ? 'current' : 'new', oldPin = null, newPin = null;
  const ok = await pinScreen({
    title: hasPin ? 'Change PIN' : 'Create a PIN',
    subtitle: hasPin ? 'Enter your current PIN' : (firstTime ? 'Locked chats stay hidden behind this PIN. Choose 4 to 8 digits.' : 'Choose 4 to 8 digits'),
    submitLabel: 'Continue',
    onSubmit: async (pin, ui) => {
      if (step === 'current') {
        const { data } = await sb.rpc('verify_lock_pin', { p_pin: pin });
        if (!data) return 'Wrong PIN. Try again.';
        oldPin = pin; step = 'new'; ui.setText('Change PIN', 'Choose a new PIN (4 to 8 digits)'); return 'next';
      }
      if (step === 'new') { newPin = pin; step = 'confirm'; ui.setText(hasPin ? 'Change PIN' : 'Create a PIN', 'Enter the same PIN again'); return 'next'; }
      if (pin !== newPin) { step = 'new'; newPin = null; ui.setText(hasPin ? 'Change PIN' : 'Create a PIN', 'Choose 4 to 8 digits'); return 'The PINs did not match. Start again.'; }
      const { error } = await sb.rpc('set_lock_pin', { p_old: oldPin, p_new: pin });
      if (error) return error.message;
      return null;
    },
  });
  if (!ok) return;
  toast('PIN saved');
  if (firstTime) { state.lockUnlocked = true; go('#/locked'); }
}

// ---------- inbox ----------
function convName(c) { return c.is_group ? (c.title || c.member_names || 'Group') : c.peer_username; }
function preview(c) {
  const who = c.last_sender === state.me.id ? 'You: ' : '';
  if (c.last_call_id) return who === 'You: ' ? 'You called' : 'Call';
  if (c.last_body) return who + c.last_body;
  if (c.last_media_type === 'image') return who + 'Sent a photo';
  if (c.last_media_type === 'video') return who + 'Sent a video';
  if (c.last_media_type === 'audio') return who + 'Sent a voice message';
  if (c.last_share === 'pin') return who + 'Shared an idea';
  if (c.last_share === 'track') return who + 'Shared a song';
  if (c.last_message_at) return who + 'Shared a post';
  return 'No messages yet';
}
function convRow(c) {
  const av = c.is_group ? h('div', { class: 'av empty group', style: 'width:52px;height:52px' }, icon('users', 24)) : avatar(c.peer_avatar, 52);
  return h('a', { href: '#/c/' + c.conversation_id, class: 'conv' + (c.unread_count ? ' unread' : '') }, av,
    h('div', { class: 'grow min0' },
      h('div', { class: 'row gap-s' }, h('span', { class: 'strong ellipsis' }, convName(c)), c.is_locked ? icon('lock', 14, 'muted') : null, c.is_muted ? icon('bellOff', 14, 'muted') : null),
      h('div', { class: 'muted small ellipsis' }, preview(c), c.last_message_at ? ' · ' + timeAgo(c.last_message_at) : '')),
    c.unread_count ? h('span', { class: 'badge' }, c.unread_count > 99 ? '99+' : String(c.unread_count)) : null);
}

export async function viewInbox(root, cleanups, locked = false) {
  if (locked && !state.lockUnlocked) return unlockLocked();
  if (!locked) {
    const fab = h('button', { class: 'reels-fab', 'aria-label': 'Watch reels', title: 'Watch reels', onclick: () => go('#/reels') }, icon('playRound', 30));
    root.append(fab);
    // Slide away to the right while the list scrolls, come back once scrolling stops
    let idle = null;
    const onScroll = () => {
      fab.classList.add('away');
      clearTimeout(idle);
      idle = setTimeout(() => fab.classList.remove('away'), 350);
    };
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    cleanups.push(() => { window.removeEventListener('scroll', onScroll, { capture: true }); clearTimeout(idle); });
  }
  let invite = null;
  if (!locked && push.supported() && push.permission() === 'default' && !localStorage.getItem('lumen.pushAsked')) {
    const card = invite = h('div', { class: 'push-invite' },
      h('span', { class: 'push-invite-ic' }, icon('bell', 20)),
      h('span', { class: 'grow' }, h('strong', {}, 'Never miss a message'), h('span', { class: 'muted small' }, 'Get notified about messages and calls, even when Lumen is closed.')),
      h('button', { class: 'btn primary small', onclick: async () => {
        localStorage.setItem('lumen.pushAsked', '1');
        try { await push.enable(); toast('Notifications are on'); } catch (e) { toast(e.message, 'error'); }
        card.remove();
      } }, 'Turn on'),
      h('button', { class: 'icon-btn', 'aria-label': 'Not now', onclick: () => { localStorage.setItem('lumen.pushAsked', '1'); card.remove(); } }, icon('x', 18)));
  }
  const callsBadge = h('span', { class: 'badge-dot calls-badge', hidden: true });
  const callsBtn = h('button', { class: 'icon-btn calls-btn', 'aria-label': 'Call log', title: 'Calls', onclick: () => go('#/calls') }, icon('phone', 23), callsBadge);
  if (!locked) unseenMissedCount().then(n => { if (n) { callsBadge.textContent = n > 9 ? '9+' : String(n); callsBadge.hidden = false; callsBtn.setAttribute('aria-label', `Call log, ${n} missed`); } }).catch(() => {});
  const lockedCount = h('span');
  if (locked) {
    root.append(h('div', { class: 'locked-hero' },
      h('div', { class: 'locked-hero-top' },
        h('button', { class: 'locked-back', 'aria-label': 'Back to messages', onclick: () => go('#/inbox') }, icon('back', 22)),
        h('span', { class: 'grow' }),
        h('button', { class: 'locked-pill', onclick: () => setPinDialog(false) }, icon('settings', 15), 'Change PIN'),
        h('button', { class: 'locked-pill solid', onclick: () => { state.lockUnlocked = false; go('#/inbox'); } }, icon('lock', 15), 'Lock')),
      h('div', { class: 'locked-hero-body' },
        h('div', { class: 'locked-icon' }, icon('lock', 28)),
        h('div', {}, h('h2', {}, 'Locked chats'), h('p', {}, lockedCount)))));
  } else {
    const title = h('h2', { class: 'inbox-title' }, 'Messages');
    longPress(title, unlockLocked);
    root.append(h('div', { class: 'inbox-head' }, title, h('span', { class: 'grow' }),
      callsBtn,
      h('button', { class: 'icon-btn', 'aria-label': 'New group', onclick: newGroup }, icon('users', 24)),
      h('button', { class: 'icon-btn', 'aria-label': 'New message', onclick: newMessage }, icon('edit', 24))));
  }

  const notesRow = h('div', { class: 'notes-row' });
  if (!locked) { root.append(notesRow); loadNotes(notesRow); }

  let tab = 'all', convs = [];
  const tabs = h('div', { class: 'tabs' });
  const list = h('div', { class: 'conv-list' }, h('div', { class: 'spinner' }));
  root.append(tabs, list);
  if (invite) tabs.before(invite);

  function draw() {
    const base = convs.filter(c => c.is_locked === locked);
    const reqs = base.filter(c => c.my_status === 'request');
    const acc = base.filter(c => c.my_status === 'accepted');
    const defs = [['all', 'All', acc], ['unread', 'Unread', acc.filter(c => c.unread_count)], ['groups', 'Groups', acc.filter(c => c.is_group)], ['requests', 'Requests', reqs]];
    tabs.replaceChildren(...defs.map(([k, label, arr]) => h('button', { class: 'tab' + (tab === k ? ' on' : ''), onclick: () => { tab = k; draw(); } },
      label, (k === 'requests' || k === 'unread') && arr.length ? h('span', { class: 'count' }, String(arr.length)) : null)));
    const rows = defs.find(d => d[0] === tab)[2];
    list.replaceChildren(...(rows.length ? rows.map(convRow) : [h('p', { class: 'muted center pad' },
      tab === 'requests' ? 'No message requests. Messages from people who don\'t follow you appear here.' :
      tab === 'unread' ? 'You\'re all caught up.' : tab === 'groups' ? 'No groups yet. Tap the group icon to create one.' :
      locked ? 'No locked chats. Open a chat and choose "Lock chat" to move it here.' : 'No messages yet. Tap the pencil icon to start a chat.')]));
    if (tab === 'requests' && rows.length) list.prepend(h('p', { class: 'muted small pad-x' }, 'Open a request to see the message, then accept or delete it. The sender won\'t know you saw it until you accept.'));
  }
  async function load() {
    const { data, error } = await sb.rpc('get_inbox');
    if (error) return fail(error);
    convs = data;
    const nLocked = convs.filter(c => c.is_locked).length;
    lockedCount.textContent = nLocked ? `${nLocked} hidden chat${nLocked === 1 ? '' : 's'} · only visible with your PIN` : 'Only visible with your PIN';
    await signUrls(convs.map(c => c.peer_avatar));
    draw();
  }
  await load();
  const ch = sb.channel('inbox-' + Date.now())
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, () => load())
    .on('postgres_changes', { event: '*', schema: 'public', table: 'conversation_members', filter: 'user_id=eq.' + state.me.id }, () => load())
    .subscribe();
  cleanups.push(() => sb.removeChannel(ch));
}

export function newMessage() {
  const input = h('input', { type: 'search', class: 'input', placeholder: 'Search people' });
  const results = h('div', { class: 'list' });
  const m = modal('New message', [input, results]);
  setTimeout(() => input.focus(), 50);
  input.oninput = async () => {
    try {
      const users = await searchUsers(input.value);
      await signUrls(users.map(u => u.avatar_path));
      results.replaceChildren(...users.map(u => {
        const row = userRow(u); row.classList.add('click');
        row.onclick = async () => {
          const { data, error } = await sb.rpc('start_direct', { p_other: u.id });
          if (error) return fail(error);
          m.close(); go('#/c/' + data);
        };
        return row;
      }));
    } catch (e) { fail(e); }
  };
}

export function newGroup() {
  const selected = new Map();
  const title = h('input', { class: 'input', maxlength: 60, placeholder: 'Group name (optional)' });
  const input = h('input', { type: 'search', class: 'input', placeholder: 'Add people' });
  const chips = h('div', { class: 'chips' });
  const results = h('div', { class: 'list' });
  const create = h('button', { class: 'btn primary block', disabled: true }, 'Create group');
  modal('New group', [title, chips, input, results, create]);
  const drawChips = () => {
    chips.replaceChildren(...[...selected.values()].map(u => h('button', { class: 'chip', onclick: () => { selected.delete(u.id); drawChips(); } }, u.username, icon('x', 12))));
    create.disabled = selected.size < 2;
    create.textContent = selected.size < 2 ? 'Select at least 2 people' : `Create group (${selected.size + 1} members)`;
  };
  drawChips();
  input.oninput = async () => {
    try {
      const users = await searchUsers(input.value);
      await signUrls(users.map(u => u.avatar_path));
      results.replaceChildren(...users.map(u => userRow(u, h('button', { class: 'btn small ' + (selected.has(u.id) ? 'ghost' : 'primary'), onclick: (e) => {
        selected.has(u.id) ? selected.delete(u.id) : selected.set(u.id, u);
        e.target.className = 'btn small ' + (selected.has(u.id) ? 'ghost' : 'primary');
        e.target.textContent = selected.has(u.id) ? 'Added' : 'Add';
        drawChips();
      } }, selected.has(u.id) ? 'Added' : 'Add'))));
    } catch (e) { fail(e); }
  };
  create.onclick = async () => {
    busy(create, true);
    const { data, error } = await sb.rpc('create_group', { p_title: title.value, p_members: [...selected.keys()] });
    busy(create, false);
    if (error) return fail(error);
    document.querySelector('.modal-wrap')?.remove();
    go('#/c/' + data);
  };
}

// ---------- chat ----------
export async function viewChat(root, cleanups, convId) {
  document.body.classList.add('chat-mode');
  cleanups.push(() => document.body.classList.remove('chat-mode'));
  const [{ data: conv, error: e1 }, { data: members, error: e2 }] = await Promise.all([
    sb.from('conversations').select('*').eq('id', convId).maybeSingle(),
    sb.from('conversation_members').select('user_id,status,is_locked,muted,theme,font,seen_at,profiles(id,username,full_name,avatar_path)').eq('conversation_id', convId),
  ]);
  if (e1 || e2) return fail(e1 || e2);
  if (!conv) { root.append(h('p', { class: 'muted center pad' }, 'This chat is unavailable.')); return; }
  const meRow = members.find(m => m.user_id === state.me.id);
  if (meRow.is_locked && !state.lockUnlocked) return unlockLocked();
  let others = members.filter(m => m.user_id !== state.me.id);
  const byId = new Map(members.map(m => [m.user_id, m.profiles]));
  const peer = conv.is_group ? null : others[0]?.profiles;
  await signUrls(members.map(m => m.profiles.avatar_path));

  const name = conv.is_group ? (conv.title || others.map(o => o.profiles.username).join(', ') || 'Group') : (peer?.username || 'Chat');
  const canCall = () => !conv.is_group && peer && meRow.status === 'accepted' && others[0]?.status === 'accepted';
  const callBtns = h('div', { class: 'row' });
  const drawCallBtns = () => callBtns.replaceChildren(...(canCall() ? [
    h('button', { class: 'icon-btn', 'aria-label': 'Voice call', title: 'Voice call', onclick: () => startCall(peer, convId, false) }, icon('phone', 22)),
    h('button', { class: 'icon-btn', 'aria-label': 'Video call', title: 'Video call', onclick: () => startCall(peer, convId, true) }, icon('video', 24))] : []));
  drawCallBtns();
  const titleEl = h('div', { class: 'grow min0 click', onclick: () => openSettings() },
    h('div', { class: 'strong ellipsis' }, name),
    h('div', { class: 'muted small ellipsis' }, conv.is_group ? `${members.length} members` : (peer?.full_name || '')));
  root.append(h('header', { class: 'chat-head' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => go(meRow.is_locked ? '#/locked' : '#/inbox') }, icon('back', 26)),
    conv.is_group ? h('div', { class: 'av empty group', style: 'width:36px;height:36px' }, icon('users', 18)) : avatar(peer?.avatar_path, 36),
    titleEl, callBtns,
    h('button', { class: 'icon-btn', 'aria-label': 'Chat settings', title: 'Chat settings', onclick: () => openSettings() }, icon('info', 23))));

  const chat = h('div', { class: 'chat' });
  const applyLook = () => { chat.className = `chat font-${meRow.font || state.me.dm_font} theme-${meRow.theme || state.me.dm_theme}`; };
  applyLook();
  const msgsEl = h('div', { class: 'msgs' });
  chat.append(msgsEl);
  root.append(chat);

  // request banner
  const banner = h('div');
  if (meRow.status === 'request') {
    banner.className = 'request-banner';
    banner.append(h('p', {}, h('strong', {}, conv.is_group ? 'You were added to a group' : `${name} wants to send you a message`)),
      h('p', { class: 'muted small' }, 'Accept to reply and let them see when you have read their messages.'),
      h('div', { class: 'row gap' },
        h('button', { class: 'btn ghost grow', onclick: leave }, 'Delete'),
        h('button', { class: 'btn primary grow', onclick: async () => {
          const { error } = await sb.from('conversation_members').update({ status: 'accepted' }).eq('conversation_id', convId).eq('user_id', state.me.id);
          if (error) return fail(error);
          meRow.status = 'accepted'; banner.remove(); composer.hidden = false; markRead();
        } }, 'Accept')));
    root.append(banner);
  }

  // composer
  const text = h('textarea', { class: 'composer-input', rows: 1, maxlength: 4000, placeholder: 'Message...' });
  text.oninput = () => { text.style.height = 'auto'; text.style.height = Math.min(120, text.scrollHeight) + 'px'; sendBtn.hidden = !text.value.trim(); micBtn.hidden = !!text.value.trim(); };
  const filePick = h('input', { type: 'file', accept: 'image/*,video/*', class: 'hidden' });
  const sendBtn = h('button', { class: 'link-btn strong', hidden: true, type: 'submit' }, 'Send');
  const micBtn = h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Record voice message' }, icon('mic', 22));
  const composer = h('form', { class: 'composer', hidden: meRow.status === 'request' },
    h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Send photo or video', onclick: () => filePick.click() }, icon('image', 22)),
    text, micBtn, sendBtn, filePick);
  root.append(composer);
  text.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey && window.matchMedia('(pointer:fine)').matches) { e.preventDefault(); composer.requestSubmit(); } });

  composer.onsubmit = async (e) => {
    e.preventDefault();
    const body = text.value.trim(); if (!body) return;
    text.value = ''; text.oninput();
    const { error } = await sb.from('messages').insert({ conversation_id: convId, body });
    if (error) { text.value = body; text.oninput(); fail(error); }
  };
  filePick.onchange = async () => {
    const f = filePick.files[0]; filePick.value = '';
    if (!f || !['image', 'video'].includes(kindOf(f))) return;
    await sendMedia(f);
  };
  async function sendMedia(f) {
    const pending = h('div', { class: 'msg mine pending' }, h('div', { class: 'bubble' }, 'Sending...'));
    msgsEl.append(pending); scrollDown();
    try {
      const path = await uploadFile(f);
      const { error } = await sb.from('messages').insert({ conversation_id: convId, media_path: path, media_type: kindOf(f) });
      if (error) throw error;
    } catch (err) { fail(err); }
    pending.remove();
  }
  let recorder = null, recStart = 0, recTimer = null;
  micBtn.onclick = async () => {
    try {
      if (!recorder) {
        recorder = await createRecorder(); recorder.start(); recStart = Date.now();
        micBtn.classList.add('recording'); micBtn.replaceChildren(icon('stop', 22));
        text.disabled = true;
        recTimer = setInterval(() => { text.placeholder = 'Recording ' + Math.floor((Date.now() - recStart) / 1000) + 's - tap stop to send'; }, 250);
      } else {
        const file = await recorder.stop(); recorder = null; clearInterval(recTimer);
        micBtn.classList.remove('recording'); micBtn.replaceChildren(icon('mic', 22));
        text.disabled = false; text.placeholder = 'Message...';
        if (Date.now() - recStart > 700) await sendMedia(file);
      }
    } catch (err) { fail(err); recorder = null; }
  };
  cleanups.push(() => { recorder?.cancel(); clearInterval(recTimer); });

  // messages
  let oldest = null, allLoaded = false;
  const seenEl = h('div', { class: 'seen muted small' });
  function scrollDown() { requestAnimationFrame(() => { chat.scrollTop = chat.scrollHeight; }); }
  function msgEl(m, prevSender) {
    const mine = m.sender_id === state.me.id;
    const sender = byId.get(m.sender_id);
    const bubble = h('div', { class: 'bubble' + (m.media_path || m.shared_post_id || m.share ? ' media' : '') + (m.call_id ? ' call-bubble' : '') });
    if (m.call_id) bubble.append(callEntry(m.call_id));
    if (m.share?.kind === 'pin') bubble.append(pinShareCard(m.share));
    if (m.share?.kind === 'track') bubble.append(trackShareCard(m.share));
    if (m.shared_post_id) bubble.append(sharedPost(m.shared_post_id));
    if (m.media_path) bubble.append(mediaEl({ path: m.media_path, type: m.media_type }, { autoplay: false, controls: m.media_type !== 'image', cls: 'msg-media' }));
    if (m.body) bubble.append(h('span', { class: 'msg-text' }, m.body));
    const el = h('div', { class: 'msg ' + (mine ? 'mine' : 'theirs'), 'data-id': m.id, 'data-ts': m.created_at, 'data-sender': m.sender_id, title: clock(m.created_at) },
      !mine && conv.is_group && prevSender !== m.sender_id ? h('span', { class: 'sender small muted' }, sender?.username || 'former member') : null,
      h('div', { class: 'row gap-s end-align' },
        !mine && conv.is_group ? (prevSender !== m.sender_id ? avatar(sender?.avatar_path, 26) : h('div', { style: 'width:26px' })) : null,
        bubble));
    if (m.media_type === 'image') bubble.querySelector('img').onclick = (e) => { e.stopPropagation(); modal('', h('img', { src: e.target.src, class: 'full-img' }), { wide: true }); };
    if (mine) longPress(el, async () => {
      if (!await confirmDialog('Unsend this message? It will be removed for everyone.', 'Unsend')) return;
      const { error } = await sb.from('messages').delete().eq('id', m.id);
      if (error) return fail(error);
      if (m.media_path) sb.storage.from('media').remove([m.media_path]);
      el.remove(); updateSeen();
    });
    return el;
  }
  const calls = new Map();
  async function loadCalls(ids) {
    const need = ids.filter(id => id && !calls.has(id));
    if (!need.length) return;
    const { data } = await sb.from('calls').select('*').in('id', need);
    (data || []).forEach(c => calls.set(c.id, c));
  }
  function callEntry(id) {
    const c = calls.get(id);
    if (!c) return h('span', { class: 'call-entry muted' }, icon('phone', 18), 'Call');
    const l = callLabel(c, state.me.id);
    const again = canCall() ? h('button', { class: 'call-again', onclick: () => startCall(peer, convId, c.video) }, 'Call back') : null;
    return h('div', { class: 'call-entry' + (l.missed ? ' missed' : '') },
      h('span', { class: 'call-ic' }, icon(c.video ? 'video' : 'phone', 18)),
      h('div', { class: 'col' }, h('strong', {}, l.title), l.sub ? h('span', { class: 'small muted' }, l.sub) : null), again);
  }
  function dayLabel(ts) {
    const d = new Date(ts), t = new Date();
    if (d.toDateString() === t.toDateString()) return 'Today';
    const y = new Date(t); y.setDate(t.getDate() - 1);
    if (d.toDateString() === y.toDateString()) return 'Yesterday';
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
  }
  function renderBatch(rows, prepend) {
    const frag = document.createDocumentFragment();
    let prevSender = null, prevDay = null;
    for (const m of rows) {
      const day = dayLabel(m.created_at);
      if (day !== prevDay) { frag.append(h('div', { class: 'day muted small' }, day)); prevDay = day; prevSender = null; }
      frag.append(msgEl(m, prevSender)); prevSender = m.sender_id;
    }
    if (prepend) { const before = chat.scrollHeight; msgsEl.prepend(frag); chat.scrollTop += chat.scrollHeight - before; }
    else msgsEl.append(frag);
  }
  async function loadOlder() {
    if (allLoaded) return;
    let q = sb.from('messages').select('*').eq('conversation_id', convId).order('created_at', { ascending: false }).limit(40);
    if (oldest) q = q.lt('created_at', oldest);
    const { data, error } = await q;
    if (error) return fail(error);
    if (data.length < 40) allLoaded = true;
    if (!data.length) { if (!oldest) msgsEl.append(h('p', { class: 'muted center pad' }, 'No messages yet. Say hi.')); return; }
    oldest = data[data.length - 1].created_at;
    await Promise.all([signUrls(data.map(m => m.media_path)), loadCalls(data.map(m => m.call_id))]);
    renderBatch(data.reverse(), !!msgsEl.children.length && !!document.contains(msgsEl.firstChild));
  }
  function updateSeen() {
    seenEl.remove();
    if (conv.is_group) {
      const lastMine = [...msgsEl.querySelectorAll('.msg.mine')].pop();
      if (!lastMine) return;
      const seenBy = others.filter(o => o.seen_at && o.seen_at >= lastMine.dataset.ts).map(o => o.profiles.username);
      if (seenBy.length) { seenEl.textContent = 'Seen by ' + seenBy.join(', '); msgsEl.append(seenEl); }
      return;
    }
    const lastMsg = [...msgsEl.querySelectorAll('.msg')].pop();
    if (!lastMsg || !lastMsg.classList.contains('mine') || !others[0]) return;
    const s = others[0].seen_at;
    seenEl.textContent = s && s >= lastMsg.dataset.ts ? 'Seen ' + timeAgo(s) + ' ago' : 'Sent';
    msgsEl.append(seenEl);
  }
  async function markRead() { if (meRow.status === 'accepted') { await sb.rpc('mark_read', { p_conv: convId }); refreshBadges(); } }

  await loadOlder();
  updateSeen(); scrollDown(); markRead();
  chat.addEventListener('scroll', () => { if (chat.scrollTop < 80) loadOlder(); }, { passive: true });

  const ch = sb.channel('chat-' + convId)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages', filter: 'conversation_id=eq.' + convId }, async ({ new: m }) => {
      if (msgsEl.querySelector(`[data-id="${m.id}"]`)) return;
      msgsEl.querySelector('.muted.center')?.remove();
      await Promise.all([signUrls([m.media_path]), loadCalls([m.call_id])]);
      const last = [...msgsEl.querySelectorAll('.msg:not(.pending)')].pop();
      const nearBottom = chat.scrollHeight - chat.scrollTop - chat.clientHeight < 200;
      const lastDay = [...msgsEl.querySelectorAll('.day')].pop()?.textContent;
      if (lastDay !== 'Today') msgsEl.append(h('div', { class: 'day muted small' }, 'Today'));
      seenEl.remove();
      const el = msgEl(m, last?.dataset.sender || null);
      const pending = msgsEl.querySelector('.msg.pending');
      pending ? pending.before(el) : msgsEl.append(el);
      updateSeen();
      if (nearBottom || m.sender_id === state.me.id) scrollDown();
      if (m.sender_id !== state.me.id && !document.hidden) markRead();
    })
    .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'messages', filter: 'conversation_id=eq.' + convId }, ({ old }) => {
      msgsEl.querySelector(`[data-id="${old.id}"]`)?.remove();
    })
    .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'conversation_members', filter: 'conversation_id=eq.' + convId }, ({ new: r }) => {
      const o = others.find(x => x.user_id === r.user_id);
      if (o) { o.seen_at = r.seen_at; o.status = r.status; updateSeen(); }
    })
    .subscribe();
  const onVis = () => { if (!document.hidden) markRead(); };
  document.addEventListener('visibilitychange', onVis);
  cleanups.push(() => { sb.removeChannel(ch); document.removeEventListener('visibilitychange', onVis); });

  function sharedPost(postId) {
    const box = h('div', { class: 'shared-post muted small' }, 'Loading post...');
    sb.rpc('feed_posts', { p_scope: 'single', p_post: postId, p_limit: 1 }).then(async ({ data }) => {
      if (!data?.length) { box.textContent = 'Post unavailable'; return; }
      const p = data[0];
      await signUrls([p.avatar_path, p.media[0].path]);
      box.className = 'shared-post click';
      box.replaceChildren(...[h('div', { class: 'row gap-s pad-s' }, avatar(p.avatar_path, 24), h('strong', { class: 'small' }, p.username)),
        mediaEl(p.media[0], { autoplay: false, cls: 'shared-media' }),
        p.caption ? h('p', { class: 'small pad-s ellipsis' }, p.caption) : null].filter(Boolean));
      box.onclick = () => go('#/p/' + p.id);
    });
    return box;
  }

  async function leave() {
    if (!await confirmDialog(conv.is_group ? 'Leave this group? You will stop receiving its messages.' : 'Delete this chat from your inbox? The other person keeps their copy.', conv.is_group ? 'Leave' : 'Delete')) return;
    const { error } = await sb.from('conversation_members').delete().eq('conversation_id', convId).eq('user_id', state.me.id);
    if (error) return fail(error);
    toast(conv.is_group ? 'You left the group' : 'Chat deleted'); refreshBadges(); go('#/inbox');
  }
  async function setLocked(on) {
    if (on) {
      const { data: hasPin } = await sb.rpc('has_lock_pin');
      if (!hasPin) { toast('Set a PIN for locked chats first'); return setPinDialog(false); }
    }
    const { error } = await sb.from('conversation_members').update({ is_locked: on }).eq('conversation_id', convId).eq('user_id', state.me.id);
    if (error) return fail(error);
    meRow.is_locked = on;
    toast(on ? 'Chat locked. Tap the app name at the top to find it.' : 'Chat unlocked');
    if (on) { state.lockUnlocked = false; go('#/inbox'); }
  }
  async function setMuted(on) {
    const { error } = await sb.from('conversation_members').update({ muted: on }).eq('conversation_id', convId).eq('user_id', state.me.id);
    if (error) return fail(error);
    meRow.muted = on; refreshBadges();
    toast(on ? 'Notifications muted for this chat' : 'Notifications on');
  }
  async function setLook(patch) {
    const { error } = await sb.from('conversation_members').update(patch).eq('conversation_id', convId).eq('user_id', state.me.id);
    if (error) return fail(error);
    Object.assign(meRow, patch); applyLook();
  }

  // Chat settings: styled sheet with profile header, quick actions, look, shared media, members
  function openSettings() {
    const close = () => { wrap.classList.add('closing'); setTimeout(() => wrap.remove(), 150); };
    window.addEventListener('hashchange', close, { once: true });
    const body = h('div', { class: 'cs-body' });
    const sheetEl = h('div', { class: 'cs-sheet' },
      h('div', { class: 'cs-grab' }),
      h('button', { class: 'nv-close', 'aria-label': 'Close', onclick: close }, icon('x', 20)), body);
    const wrap = h('div', { class: 'nv-wrap', onclick: (e) => { if (e.target === wrap) close(); } }, sheetEl);
    document.body.append(wrap);

    const action = (ic, label, fn, on = false) => h('button', { class: 'cs-action' + (on ? ' on' : ''), onclick: fn },
      h('span', { class: 'cs-action-ic' }, icon(ic, 22)), h('span', {}, label));
    const section = (title, ...kids) => h('section', { class: 'cs-section' }, h('h4', {}, title), ...kids);
    const row = (ic, label, right, fn, danger) => h(fn ? 'button' : 'div', { class: 'cs-row' + (danger ? ' danger' : ''), onclick: fn || null },
      h('span', { class: 'cs-row-ic' }, icon(ic, 20)), h('span', { class: 'grow' }, label), right || null);

    function draw() {
      const actions = h('div', { class: 'cs-actions' });
      if (!conv.is_group && peer) {
        actions.append(action('user', 'Profile', () => { close(); go('#/u/' + peer.username); }));
        if (canCall()) {
          actions.append(action('phone', 'Audio', () => { close(); startCall(peer, convId, false); }));
          actions.append(action('video', 'Video', () => { close(); startCall(peer, convId, true); }));
        }
      } else actions.append(action('users', 'Add people', () => addPeople()));
      actions.append(action(meRow.muted ? 'bellOff' : 'bell', meRow.muted ? 'Unmute' : 'Mute', async () => { await setMuted(!meRow.muted); draw(); }, meRow.muted));
      actions.append(action(meRow.is_locked ? 'unlock' : 'lock', meRow.is_locked ? 'Unlock' : 'Lock', async () => { await setLocked(!meRow.is_locked); if (!meRow.is_locked) draw(); }, meRow.is_locked));

      const themes = [['default', 'Default'], ['midnight', 'Midnight'], ['forest', 'Forest'], ['sand', 'Sand'], ['rose', 'Rose']];
      const curTheme = meRow.theme || state.me.dm_theme;
      const themeRow = h('div', { class: 'cs-themes' }, themes.map(([k, label]) =>
        h('button', { class: 'cs-theme theme-' + k + (curTheme === k ? ' on' : ''), onclick: async () => { await setLook({ theme: k }); draw(); } },
          h('span', { class: 'cs-swatch' }, h('i', { class: 'a' }), h('i', { class: 'b' })), h('span', { class: 'small' }, label))));
      const fonts = [['system', 'Default'], ['serif', 'Serif'], ['mono', 'Mono'], ['rounded', 'Rounded']];
      const curFont = meRow.font || state.me.dm_font;
      const fontRow = h('div', { class: 'cs-fonts' }, fonts.map(([k, label]) =>
        h('button', { class: 'cs-font font-' + k + (curFont === k ? ' on' : ''), onclick: async () => { await setLook({ font: k }); draw(); } }, h('span', { class: 'bubble' }, 'Aa'), h('span', { class: 'small' }, label))));
      const media = h('div', { class: 'cs-media' }, h('div', { class: 'spinner' }));

      body.replaceChildren(...[
        h('div', { class: 'cs-head' },
          conv.is_group ? h('div', { class: 'av empty group', style: 'width:84px;height:84px' }, icon('users', 36)) : avatar(peer?.avatar_path, 84),
          h('div', { class: 'cs-name' }, conv.is_group ? (conv.title || name) : (peer?.full_name || peer?.username || name)),
          h('div', { class: 'muted small' }, conv.is_group ? `${members.length} members` : '@' + (peer?.username || '')),
          conv.is_group ? renameGroup() : null),
        actions,
        section('Appearance', h('div', { class: 'small muted' }, 'Only changes how this chat looks for you.'), themeRow, fontRow,
          (meRow.theme || meRow.font) ? h('button', { class: 'link-btn small', onclick: async () => { await setLook({ theme: null, font: null }); draw(); } }, 'Use my default look') : null),
        section('Photos and videos', media),
        conv.is_group ? section(`Members (${members.length})`, h('div', { class: 'list' }, members.map(m => h('a', { href: '#/u/' + m.profiles.username, onclick: close },
          userRow(m.profiles, m.user_id === conv.created_by ? h('span', { class: 'muted small' }, 'Creator') : m.status === 'request' ? h('span', { class: 'muted small' }, 'Invited') : null))))) : null,
        section('Privacy',
          row('lock', meRow.is_locked ? 'Unlock chat' : 'Lock chat', h('span', { class: 'muted small' }, meRow.is_locked ? 'Hidden behind PIN' : 'Hide behind PIN'), async () => { await setLocked(!meRow.is_locked); if (!meRow.is_locked) draw(); }),
          row(meRow.muted ? 'bellOff' : 'bell', 'Mute notifications', h('input', { type: 'checkbox', class: 'switch', checked: meRow.muted, onclick: (e) => e.stopPropagation(), onchange: async (e) => { await setMuted(e.target.checked); draw(); } }))),
        section('', row('trash', conv.is_group ? 'Leave group' : 'Delete chat', null, () => { close(); leave(); }, true))].filter(Boolean));
      loadMedia(media, close);
    }
    function renameGroup() {
      const inp = h('input', { class: 'input cs-rename', maxlength: 60, placeholder: 'Group name' }); inp.value = conv.title || '';
      const save = h('button', { class: 'btn ghost small' }, 'Rename');
      save.onclick = async () => {
        const { error } = await sb.from('conversations').update({ title: inp.value.trim() || null }).eq('id', convId);
        if (error) return fail(error);
        conv.title = inp.value.trim() || null; titleEl.firstChild.textContent = conv.title || name; toast('Group renamed'); draw();
      };
      return h('div', { class: 'row gap-s cs-rename-row' }, inp, save);
    }
    function addPeople() {
      const addIn = h('input', { type: 'search', class: 'input', placeholder: 'Search people' });
      const addRes = h('div', { class: 'list' });
      modal('Add people', [addIn, addRes]);
      addIn.oninput = async () => {
        const users = (await searchUsers(addIn.value)).filter(u => !byId.has(u.id));
        await signUrls(users.map(u => u.avatar_path));
        addRes.replaceChildren(...users.map(u => userRow(u, h('button', { class: 'btn primary small', onclick: async (e) => {
          const { error } = await sb.rpc('add_group_members', { p_conv: convId, p_members: [u.id] });
          if (error) return fail(error);
          e.target.disabled = true; e.target.textContent = 'Added';
          byId.set(u.id, u); members.push({ user_id: u.id, status: 'request', seen_at: null, profiles: u });
          others.push({ user_id: u.id, status: 'request', seen_at: null, profiles: u }); draw();
        } }, 'Add'))));
      };
    }
    async function loadMedia(box, closeSheet) {
      const { data, error } = await sb.from('messages').select('id,media_path,media_type').eq('conversation_id', convId)
        .in('media_type', ['image', 'video']).order('created_at', { ascending: false }).limit(30);
      if (error) return fail(error);
      if (!data.length) { box.replaceChildren(h('p', { class: 'muted small' }, 'Photos and videos you send here will show up here.')); return; }
      const get = await signUrls(data.map(m => m.media_path));
      box.replaceChildren(...data.map(m => {
        const el = m.media_type === 'video' ? h('video', { src: get(m.media_path) + '#t=0.1', muted: true, preload: 'metadata' }) : h('img', { src: get(m.media_path), alt: '', loading: 'lazy' });
        return h('button', { class: 'cs-tile', onclick: () => {
          closeSheet();
          modal('', m.media_type === 'video' ? h('video', { src: get(m.media_path), controls: true, autoplay: true, playsinline: true, class: 'full-img' }) : h('img', { src: get(m.media_path), class: 'full-img' }), { wide: true });
        } }, el, m.media_type === 'video' ? h('span', { class: 'tile-ic' }, icon('play', 14)) : null);
      }));
    }
    draw();
  }
}
