// Direct messages: inbox tabs, notes row, chats, groups, requests, locked chats.
import { sb, state, h, icon, go, toast, fail, modal, sheet, confirmDialog, busy, timeAgo, clock,
  avatar, mediaEl, signUrls, uploadFile, kindOf, createRecorder, searchUsers, userRow, longPress } from './core.js';
import { noteContent } from './feed.js';
import { refreshBadges } from './app.js';

// ---------- locked chats PIN ----------
export async function unlockLocked() {
  if (state.lockUnlocked) return go('#/locked');
  const { data: hasPin, error } = await sb.rpc('has_lock_pin');
  if (error) return fail(error);
  if (!hasPin) return setPinDialog(true);
  const input = h('input', { class: 'input pin', type: 'password', inputmode: 'numeric', maxlength: 8, autocomplete: 'off', placeholder: 'PIN' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Unlock');
  const form = h('form', { class: 'col gap' }, h('p', { class: 'muted' }, 'Enter your PIN to open locked chats.'), input, btn);
  const m = modal('Locked chats', form);
  setTimeout(() => input.focus(), 50);
  form.onsubmit = async (e) => {
    e.preventDefault();
    busy(btn, true);
    const { data: ok, error: err } = await sb.rpc('verify_lock_pin', { p_pin: input.value });
    busy(btn, false);
    if (err) return fail(err);
    if (!ok) { input.value = ''; input.classList.add('shake'); setTimeout(() => input.classList.remove('shake'), 400); return toast('Wrong PIN', 'error'); }
    state.lockUnlocked = true; m.close(); go('#/locked');
  };
}

export async function setPinDialog(firstTime) {
  const { data: hasPin } = await sb.rpc('has_lock_pin');
  const old = h('input', { class: 'input pin', type: 'password', inputmode: 'numeric', maxlength: 8, placeholder: 'Current PIN' });
  const pin = h('input', { class: 'input pin', type: 'password', inputmode: 'numeric', maxlength: 8, placeholder: 'New PIN (4-8 digits)' });
  const pin2 = h('input', { class: 'input pin', type: 'password', inputmode: 'numeric', maxlength: 8, placeholder: 'Repeat new PIN' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Save PIN');
  const form = h('form', { class: 'col gap' },
    h('p', { class: 'muted' }, firstTime ? 'Locked chats are hidden from your inbox. Long-press the app name or the Messages title to open them. Set a PIN first.'
      : 'Change the PIN that protects your locked chats.'),
    hasPin ? old : null, pin, pin2, btn);
  const m = modal(hasPin ? 'Change PIN' : 'Set a PIN', form);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!/^\d{4,8}$/.test(pin.value)) return toast('PIN must be 4 to 8 digits', 'error');
    if (pin.value !== pin2.value) return toast('PINs do not match', 'error');
    busy(btn, true);
    const { error } = await sb.rpc('set_lock_pin', { p_old: hasPin ? old.value : null, p_new: pin.value });
    busy(btn, false);
    if (error) return fail(error);
    m.close(); toast('PIN saved');
    if (firstTime) { state.lockUnlocked = true; go('#/locked'); }
  };
}

// ---------- inbox ----------
function convName(c) { return c.is_group ? (c.title || c.member_names || 'Group') : c.peer_username; }
function preview(c) {
  const who = c.last_sender === state.me.id ? 'You: ' : '';
  if (c.last_body) return who + c.last_body;
  if (c.last_media_type === 'image') return who + 'Sent a photo';
  if (c.last_media_type === 'video') return who + 'Sent a video';
  if (c.last_media_type === 'audio') return who + 'Sent a voice message';
  if (c.last_message_at) return who + 'Shared a post';
  return 'No messages yet';
}
function convRow(c) {
  const av = c.is_group ? h('div', { class: 'av empty group', style: 'width:52px;height:52px' }, icon('users', 24)) : avatar(c.peer_avatar, 52);
  return h('a', { href: '#/c/' + c.conversation_id, class: 'conv' + (c.unread_count ? ' unread' : '') }, av,
    h('div', { class: 'grow min0' },
      h('div', { class: 'row gap-s' }, h('span', { class: 'strong ellipsis' }, convName(c)), c.is_locked ? icon('lock', 14, 'muted') : null),
      h('div', { class: 'muted small ellipsis' }, preview(c), c.last_message_at ? ' · ' + timeAgo(c.last_message_at) : '')),
    c.unread_count ? h('span', { class: 'badge' }, c.unread_count > 99 ? '99+' : String(c.unread_count)) : null);
}

export async function viewInbox(root, cleanups, locked = false) {
  if (locked && !state.lockUnlocked) return unlockLocked();
  const title = h('h2', { class: 'inbox-title' }, locked ? 'Locked chats' : 'Messages');
  if (!locked) longPress(title, unlockLocked);
  root.append(h('div', { class: 'inbox-head' }, title, h('span', { class: 'grow' }),
    locked ? h('button', { class: 'btn ghost small', onclick: () => { state.lockUnlocked = false; go('#/inbox'); } }, icon('lock', 16), ' Hide') : null,
    h('button', { class: 'icon-btn', 'aria-label': 'New group', onclick: newGroup }, icon('users', 24)),
    h('button', { class: 'icon-btn', 'aria-label': 'New message', onclick: newMessage }, icon('edit', 24))));

  const notesRow = h('div', { class: 'notes-row' });
  if (!locked) { root.append(notesRow); loadNotes(notesRow); }

  let tab = 'all', convs = [];
  const tabs = h('div', { class: 'tabs' });
  const search = h('input', { type: 'search', class: 'input', placeholder: 'Search chats' });
  const list = h('div', { class: 'conv-list' }, h('div', { class: 'spinner' }));
  root.append(h('div', { class: 'pad-x' }, search), tabs, list);
  search.oninput = draw;

  function draw() {
    const base = convs.filter(c => c.is_locked === locked);
    const reqs = base.filter(c => c.my_status === 'request');
    const acc = base.filter(c => c.my_status === 'accepted');
    const defs = [['all', 'All', acc], ['unread', 'Unread', acc.filter(c => c.unread_count)], ['groups', 'Groups', acc.filter(c => c.is_group)], ['requests', 'Requests', reqs]];
    tabs.replaceChildren(...defs.map(([k, label, arr]) => h('button', { class: 'tab' + (tab === k ? ' on' : ''), onclick: () => { tab = k; draw(); } },
      label, (k === 'requests' || k === 'unread') && arr.length ? h('span', { class: 'count' }, String(arr.length)) : null)));
    const q = search.value.trim().toLowerCase();
    const rows = defs.find(d => d[0] === tab)[2].filter(c => !q || convName(c).toLowerCase().includes(q));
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

async function loadNotes(row) {
  const { data: fl } = await sb.from('follows').select('following_id').eq('follower_id', state.me.id).eq('status', 'accepted');
  const ids = [state.me.id, ...(fl || []).map(f => f.following_id)];
  const { data, error } = await sb.from('notes').select('*,profiles(id,username,avatar_path)').in('author_id', ids)
    .gt('expires_at', new Date().toISOString()).order('created_at', { ascending: false });
  if (error) return fail(error);
  await signUrls(data.map(n => n.profiles.avatar_path).concat(state.me.avatar_path));
  const mine = data.find(n => n.author_id === state.me.id);
  const bubble = (n) => h('div', { class: 'note-bubble' }, n.body || (n.audio_path ? (n.audio_title || 'Audio') : 'Photo'),
    n.audio_path ? icon('music', 12) : null);
  const myItem = h('button', { class: 'note-item', onclick: () => go('#/create/note') },
    mine ? bubble(mine) : h('div', { class: 'note-bubble muted' }, 'Your note'),
    avatar(state.me.avatar_path, 60), h('span', { class: 'small' }, 'Your note'));
  row.replaceChildren(myItem, ...data.filter(n => n.author_id !== state.me.id).map(n =>
    h('button', { class: 'note-item', onclick: () => openNote(n) }, bubble(n), avatar(n.profiles.avatar_path, 60),
      h('span', { class: 'small ellipsis' }, n.profiles.username))));
}

function openNote(n) {
  const input = h('input', { class: 'input grow', placeholder: 'Reply to ' + n.profiles.username + '...', maxlength: 500 });
  const form = h('form', { class: 'row gap-s' }, input, h('button', { class: 'btn primary', type: 'submit' }, 'Send'));
  const m = modal(n.profiles.username + '\'s note', [h('p', { class: 'muted small' }, timeAgo(n.created_at) + ' ago'), noteContent(n), form]);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const text = input.value.trim(); if (!text) return;
    const { data: conv, error } = await sb.rpc('start_direct', { p_other: n.author_id });
    if (error) return fail(error);
    const quoted = n.body ? `"${n.body}"` : n.audio_title ? `"${n.audio_title}"` : 'your note';
    const { error: e2 } = await sb.from('messages').insert({ conversation_id: conv, body: `Replied to ${quoted}: ${text}` });
    if (e2) return fail(e2);
    m.close(); toast('Reply sent');
  };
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
    sb.from('conversation_members').select('user_id,status,is_locked,seen_at,profiles(id,username,full_name,avatar_path)').eq('conversation_id', convId),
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
  const titleEl = h('div', { class: 'grow min0 click', onclick: () => conv.is_group ? groupInfo() : peer && go('#/u/' + peer.username) },
    h('div', { class: 'strong ellipsis' }, name),
    h('div', { class: 'muted small ellipsis' }, conv.is_group ? `${members.length} members` : (peer?.full_name || '')));
  root.append(h('header', { class: 'chat-head' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => go(meRow.is_locked ? '#/locked' : '#/inbox') }, icon('back', 26)),
    conv.is_group ? h('div', { class: 'av empty group', style: 'width:36px;height:36px' }, icon('users', 18)) : avatar(peer?.avatar_path, 36),
    titleEl,
    h('button', { class: 'icon-btn', 'aria-label': 'Chat options', onclick: chatMenu }, icon('more', 24))));

  const chat = h('div', { class: `chat font-${state.me.dm_font} theme-${state.me.dm_theme}` });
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
    const bubble = h('div', { class: 'bubble' + (m.media_path || m.shared_post_id ? ' media' : '') });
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
    await signUrls(data.map(m => m.media_path));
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
      await signUrls([m.media_path]);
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
    toast(on ? 'Chat locked. Long-press the Messages title to find it.' : 'Chat unlocked');
    if (on) { state.lockUnlocked = false; go('#/inbox'); }
  }
  function chatMenu() {
    const acts = [];
    if (!conv.is_group && peer) acts.push({ label: 'View profile', run: () => go('#/u/' + peer.username) });
    if (conv.is_group) acts.push({ label: 'Group info', run: groupInfo });
    acts.push(meRow.is_locked ? { label: 'Unlock chat', run: () => setLocked(false) } : { label: 'Lock chat', run: () => setLocked(true) });
    acts.push({ label: 'Chat font and theme', run: () => go('#/settings') });
    acts.push({ label: conv.is_group ? 'Leave group' : 'Delete chat', danger: true, run: leave });
    sheet(acts);
  }
  function groupInfo() {
    const nameIn = h('input', { class: 'input', maxlength: 60, placeholder: 'Group name' }); nameIn.value = conv.title || '';
    const saveName = h('button', { class: 'btn ghost small' }, 'Rename');
    saveName.onclick = async () => {
      const { error } = await sb.from('conversations').update({ title: nameIn.value.trim() || null }).eq('id', convId);
      if (error) return fail(error);
      conv.title = nameIn.value.trim() || null; titleEl.firstChild.textContent = conv.title || name; toast('Group renamed');
    };
    const addIn = h('input', { type: 'search', class: 'input', placeholder: 'Add people' });
    const addRes = h('div', { class: 'list' });
    addIn.oninput = async () => {
      const users = (await searchUsers(addIn.value)).filter(u => !byId.has(u.id));
      await signUrls(users.map(u => u.avatar_path));
      addRes.replaceChildren(...users.map(u => userRow(u, h('button', { class: 'btn primary small', onclick: async (e) => {
        const { error } = await sb.rpc('add_group_members', { p_conv: convId, p_members: [u.id] });
        if (error) return fail(error);
        e.target.disabled = true; e.target.textContent = 'Added';
        byId.set(u.id, u); others.push({ user_id: u.id, status: 'request', seen_at: null, profiles: u });
      } }, 'Add'))));
    };
    modal('Group info', [
      h('div', { class: 'row gap-s' }, nameIn, saveName),
      h('h4', {}, `Members (${members.length})`),
      h('div', { class: 'list' }, members.map(m => h('a', { href: '#/u/' + m.profiles.username, onclick: () => document.querySelector('.modal-wrap')?.remove() },
        userRow(m.profiles, m.status === 'request' ? h('span', { class: 'muted small' }, 'Invited') : null)))),
      h('h4', {}, 'Add people'), addIn, addRes,
    ]);
  }
}
