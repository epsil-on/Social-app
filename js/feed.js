// Feed, posts, comments, reels, stories, create (post / story / reel / note).
import { sb, state, h, icon, go, toast, fail, modal, sheet, confirmDialog, busy, timeAgo, plural,
  avatar, mediaEl, mediaUrl, signUrls, uploadFile, kindOf, videoObserver, createRecorder, searchUsers, userRow } from './core.js';

// ---------- pagination ----------
export function paginate(list, scope, { user = null, render = postCard, pageSize = 10, onEmpty, cleanups } = {}) {
  let cursor = null, done = false, loading = false;
  const sentinel = h('div', { class: 'sentinel' }, h('div', { class: 'spinner' }));
  list.after(sentinel);
  async function more() {
    if (loading || done) return;
    loading = true;
    const { data, error } = await sb.rpc('feed_posts', { p_scope: scope, p_before: cursor, p_limit: pageSize, p_user: user });
    loading = false;
    if (error) { fail(error); done = true; sentinel.remove(); return; }
    const paths = data.flatMap(p => [p.avatar_path, ...p.media.map(m => m.path)]);
    await signUrls(paths);
    if (!cursor && !data.length && onEmpty) onEmpty();
    data.forEach(p => list.append(render(p)));
    if (data.length) cursor = data[data.length - 1].created_at;
    if (data.length < pageSize) { done = true; sentinel.remove(); }
  }
  const io = new IntersectionObserver(e => { if (e[0].isIntersecting) more(); }, { rootMargin: '600px' });
  io.observe(sentinel);
  cleanups?.push(() => io.disconnect());
  return more;
}

// ---------- post card ----------
export function postCard(p) {
  const likeBtn = h('button', { class: 'icon-btn' + (p.liked ? ' liked' : ''), 'aria-label': 'Like' }, icon(p.liked ? 'heart' : 'heart', 26));
  const likeCount = h('button', { class: 'link strong', onclick: () => showLikers(p.id) });
  const setLikes = () => { likeCount.textContent = plural(p.like_count, 'like'); likeBtn.classList.toggle('liked', p.liked); };
  setLikes();
  async function toggleLike() {
    const was = p.liked;
    p.liked = !was; p.like_count += was ? -1 : 1; setLikes();
    const q = was ? sb.from('likes').delete().eq('post_id', p.id).eq('user_id', state.me.id)
                  : sb.from('likes').insert({ post_id: p.id });
    const { error } = await q;
    if (error) { p.liked = was; p.like_count += was ? 1 : -1; setLikes(); fail(error); }
  }
  likeBtn.onclick = toggleLike;

  const captionEl = h('span', {}, p.caption);
  const card = h('article', { class: 'post' },
    h('header', { class: 'post-head' },
      h('a', { href: '#/u/' + p.username, class: 'row gap-s' }, avatar(p.avatar_path, 34), h('span', { class: 'strong' }, p.username)),
      h('span', { class: 'muted small' }, ' · ' + timeAgo(p.created_at)),
      p.kind === 'reel' ? h('span', { class: 'tag' }, 'Reel') : null,
      h('span', { class: 'grow' }),
      h('button', { class: 'icon-btn', 'aria-label': 'Options', onclick: () => postMenu(p, card, captionEl) }, icon('more', 22))),
    carousel(p.media, toggleLikeIfNotLiked),
    h('div', { class: 'post-actions' }, likeBtn,
      h('button', { class: 'icon-btn', 'aria-label': 'Comments', onclick: () => go('#/p/' + p.id) }, icon('comment', 25)),
      h('button', { class: 'icon-btn', 'aria-label': 'Send', onclick: () => shareToDM(p) }, icon('send', 24))),
    h('div', { class: 'post-meta' },
      likeCount,
      p.caption ? h('p', { class: 'caption' }, h('a', { href: '#/u/' + p.username, class: 'strong' }, p.username), ' ', captionEl) : null,
      p.comment_count ? h('a', { href: '#/p/' + p.id, class: 'muted' }, `View ${p.comment_count === 1 ? '1 comment' : 'all ' + p.comment_count + ' comments'}`) : null));
  function toggleLikeIfNotLiked() { if (!p.liked) toggleLike(); }
  return card;
}

function postMenu(p, card, captionEl) {
  const mine = p.author_id === state.me.id;
  const acts = [
    { label: 'Go to post', run: () => go('#/p/' + p.id) },
    { label: 'Send to a chat', run: () => shareToDM(p) },
  ];
  if (mine) {
    acts.push({ label: 'Edit caption', run: () => editCaption(p, captionEl) });
    acts.push({ label: 'Delete', danger: true, run: async () => {
      if (!await confirmDialog('Delete this post? This cannot be undone.', 'Delete')) return;
      const { error } = await sb.from('posts').delete().eq('id', p.id);
      if (error) return fail(error);
      await sb.storage.from('media').remove(p.media.map(m => m.path));
      card.remove(); toast('Post deleted');
      if (location.hash.startsWith('#/p/')) history.back();
    } });
  }
  sheet(acts);
}

function editCaption(p, captionEl) {
  const ta = h('textarea', { maxlength: 2200, rows: 5 }); ta.value = p.caption;
  const save = h('button', { class: 'btn primary block' }, 'Save');
  const m = modal('Edit caption', [ta, save]);
  save.onclick = async () => {
    busy(save, true);
    const { error } = await sb.from('posts').update({ caption: ta.value.trim() }).eq('id', p.id);
    busy(save, false);
    if (error) return fail(error);
    p.caption = ta.value.trim(); captionEl.textContent = p.caption; m.close();
  };
}

export function carousel(media, onDoubleTap) {
  const track = h('div', { class: 'carousel' }, media.map(m => h('div', { class: 'slide' }, mediaEl(m))));
  const dots = media.length > 1 ? h('div', { class: 'dots' }, media.map((_, i) => h('span', { class: i ? '' : 'on' }))) : null;
  if (dots) track.addEventListener('scroll', () => {
    const i = Math.round(track.scrollLeft / track.clientWidth);
    [...dots.children].forEach((d, j) => d.classList.toggle('on', i === j));
  }, { passive: true });
  let last = 0;
  track.addEventListener('pointerup', (e) => {
    const now = Date.now();
    if (now - last < 300 && onDoubleTap) {
      onDoubleTap();
      const heart = icon('heart', 90, 'burst');
      track.parentElement.append(heart); setTimeout(() => heart.remove(), 800);
      e.preventDefault();
    }
    last = now;
  });
  return h('div', { class: 'media-wrap' }, track, dots);
}

async function showLikers(postId) {
  const list = h('div', { class: 'list' }, h('div', { class: 'spinner' }));
  modal('Likes', list);
  const { data, error } = await sb.from('likes').select('profiles(id,username,full_name,avatar_path)')
    .eq('post_id', postId).order('created_at', { ascending: false }).limit(200);
  if (error) return fail(error);
  list.replaceChildren(...(data.length ? data.map(r => h('a', { href: '#/u/' + r.profiles.username, onclick: () => document.querySelector('.modal-wrap')?.remove() }, userRow(r.profiles)))
    : [h('p', { class: 'muted center' }, 'No likes yet')]));
}

// ---------- share a post into a chat ----------
export async function shareToDM(p) {
  const results = h('div', { class: 'list' });
  const input = h('input', { type: 'search', placeholder: 'Search people', class: 'input' });
  const m = modal('Send to', [input, results]);
  async function send(convId, label) {
    const { error } = await sb.from('messages').insert({ conversation_id: convId, shared_post_id: p.id });
    if (error) return fail(error);
    m.close(); toast('Sent to ' + label);
  }
  async function showRecent() {
    const { data, error } = await sb.rpc('get_inbox');
    if (error) return fail(error);
    const rows = data.filter(c => c.my_status === 'accepted' && !c.is_locked).slice(0, 15);
    results.replaceChildren(...rows.map(c => {
      const name = c.is_group ? (c.title || c.member_names) : c.peer_username;
      return h('div', { class: 'user-row' }, c.is_group ? h('div', { class: 'av empty group', style: 'width:44px;height:44px' }, icon('users', 22)) : avatar(c.peer_avatar, 44),
        h('div', { class: 'grow strong' }, name),
        h('button', { class: 'btn primary small', onclick: () => send(c.conversation_id, name) }, 'Send'));
    }));
    if (!rows.length) results.append(h('p', { class: 'muted center' }, 'Search for someone to send this post to'));
  }
  input.addEventListener('input', async () => {
    if (!input.value.trim()) return showRecent();
    try {
      const users = await searchUsers(input.value);
      results.replaceChildren(...users.map(u => userRow(u, h('button', { class: 'btn primary small', onclick: async () => {
        const { data, error } = await sb.rpc('start_direct', { p_other: u.id });
        if (error) return fail(error);
        send(data, u.username);
      } }, 'Send'))));
    } catch (e) { fail(e); }
  });
  showRecent();
}

// ---------- views ----------
export async function viewFeed(root, cleanups) {
  const tray = h('div', { class: 'tray' });
  const list = h('div', { class: 'posts' });
  root.append(tray, list);
  loadTray(tray);
  const loadMore = paginate(list, 'following', { cleanups, onEmpty: () => {
    const sug = h('div', { class: 'posts' });
    list.append(h('div', { class: 'empty-feed' }, h('strong', {}, 'Your feed is empty'),
      h('p', { class: 'muted' }, 'Follow people to see their posts here. Here are recent posts from public accounts.')));
    list.after(sug);
    paginate(sug, 'explore', { cleanups })();
  } });
  loadMore();
}

export async function viewPost(root, cleanups, id) {
  const { data, error } = await sb.rpc('feed_posts', { p_scope: 'single', p_post: id, p_limit: 1 });
  if (error) return fail(error);
  if (!data.length) { root.append(h('p', { class: 'muted center pad' }, 'This post is unavailable.')); return; }
  const p = data[0];
  root.append(postCard(p));
  const list = h('div', { class: 'comments' });
  const input = h('input', { class: 'input grow', placeholder: 'Add a comment...', maxlength: 1000 });
  const btn = h('button', { class: 'btn link-btn', type: 'submit' }, 'Post');
  const form = h('form', { class: 'comment-form' }, avatar(state.me.avatar_path, 32), input, btn);
  root.append(h('h3', { class: 'section-title' }, 'Comments'), list, form);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = input.value.trim(); if (!body) return;
    busy(btn, true, '...');
    const { data: c, error: err } = await sb.from('comments').insert({ post_id: id, body })
      .select('id,body,created_at,author_id,profiles(username,avatar_path)').single();
    busy(btn, false);
    if (err) return fail(err);
    input.value = ''; list.querySelector('.muted.center')?.remove(); list.append(commentRow(c, p));
  };
  const { data: cs, error: e2 } = await sb.from('comments').select('id,body,created_at,author_id,profiles(username,avatar_path)')
    .eq('post_id', id).order('created_at').limit(500);
  if (e2) return fail(e2);
  list.append(...(cs.length ? cs.map(c => commentRow(c, p)) : [h('p', { class: 'muted center' }, 'No comments yet')]));
}

function commentRow(c, p) {
  const canDelete = c.author_id === state.me.id || p.author_id === state.me.id;
  const row = h('div', { class: 'comment' },
    h('a', { href: '#/u/' + c.profiles.username }, avatar(c.profiles.avatar_path, 32)),
    h('div', { class: 'grow' },
      h('p', {}, h('a', { href: '#/u/' + c.profiles.username, class: 'strong' }, c.profiles.username), ' ', c.body),
      h('span', { class: 'muted small' }, timeAgo(c.created_at))),
    canDelete ? h('button', { class: 'icon-btn small', 'aria-label': 'Delete comment', onclick: async () => {
      if (!await confirmDialog('Delete this comment?', 'Delete')) return;
      const { error } = await sb.from('comments').delete().eq('id', c.id);
      if (error) return fail(error);
      row.remove();
    } }, icon('trash', 16)) : null);
  return row;
}

// ---------- reels ----------
export async function viewReels(root, cleanups) {
  document.body.classList.add('immersive');
  cleanups.push(() => document.body.classList.remove('immersive'));
  const list = h('div', { class: 'reels' });
  root.append(h('div', { class: 'reels-top' }, h('strong', {}, 'Reels')), list);
  const more = paginate(list, 'reels', { cleanups, pageSize: 6, render: reelCard, onEmpty: () =>
    list.append(h('div', { class: 'reel empty' }, h('p', {}, 'No reels yet. Create the first one.'),
      h('a', { class: 'btn primary', href: '#/create/reel' }, 'Create a reel'))) });
  more();
}

function reelCard(p) {
  const item = p.media[0];
  const v = h('video', { playsinline: true, loop: true, preload: 'metadata', class: 'reel-video' });
  v.muted = state.reelsMuted ?? true;
  mediaUrl(item.path).then(u => { v.src = u; });
  videoObserver.observe(v);
  const muteBtn = h('button', { class: 'icon-btn light', 'aria-label': 'Sound' }, icon(v.muted ? 'mute' : 'volume', 22));
  muteBtn.onclick = (e) => { e.stopPropagation(); v.muted = !v.muted; state.reelsMuted = v.muted; muteBtn.replaceChildren(icon(v.muted ? 'mute' : 'volume', 22)); };
  v.onclick = () => (v.paused ? v.play() : v.pause());
  const likeBtn = h('button', { class: 'icon-btn light' + (p.liked ? ' liked' : '') }, icon('heart', 30));
  const likeN = h('span', {}, String(p.like_count));
  likeBtn.onclick = async () => {
    const was = p.liked; p.liked = !was; p.like_count += was ? -1 : 1;
    likeBtn.classList.toggle('liked', p.liked); likeN.textContent = p.like_count;
    const { error } = was ? await sb.from('likes').delete().eq('post_id', p.id).eq('user_id', state.me.id)
                          : await sb.from('likes').insert({ post_id: p.id });
    if (error) fail(error);
  };
  return h('section', { class: 'reel' }, v,
    h('div', { class: 'reel-side' },
      h('div', { class: 'col center' }, likeBtn, likeN),
      h('div', { class: 'col center' }, h('button', { class: 'icon-btn light', onclick: () => go('#/p/' + p.id) }, icon('comment', 28)), h('span', {}, String(p.comment_count))),
      h('button', { class: 'icon-btn light', onclick: () => shareToDM(p) }, icon('send', 26)),
      muteBtn),
    h('div', { class: 'reel-info' },
      h('a', { href: '#/u/' + p.username, class: 'row gap-s' }, avatar(p.avatar_path, 32), h('strong', {}, p.username)),
      p.caption ? h('p', {}, p.caption) : null));
}

// ---------- stories ----------
export async function loadTray(tray) {
  const { data, error } = await sb.rpc('story_tray');
  if (error) return fail(error);
  await signUrls([state.me.avatar_path, ...data.map(d => d.avatar_path)]);
  const mineActive = data.find(d => d.author_id === state.me.id);
  const others = data.filter(d => d.author_id !== state.me.id);
  const order = [...(mineActive ? [mineActive] : []), ...others];
  const mineEl = h('button', { class: 'tray-item' },
    h('div', { class: 'tray-av' }, avatar(state.me.avatar_path, 62, mineActive ? 'ring seen' : ''),
      h('span', { class: 'tray-add' }, icon('plus', 16))),
    h('span', { class: 'small' }, 'Your story'));
  mineEl.onclick = () => mineActive ? openStories(order, 0, () => loadTray(tray)) : go('#/create/story');
  tray.replaceChildren(mineEl, ...others.map(d => {
    const el = h('button', { class: 'tray-item' }, avatar(d.avatar_path, 62, 'ring ' + (d.has_unseen ? 'new' : 'seen')),
      h('span', { class: 'small ellipsis' }, d.username));
    el.onclick = () => openStories(order, order.indexOf(d), () => loadTray(tray));
    return el;
  }));
}

export async function openStories(authors, startIdx, onClose) {
  let ai = startIdx, si = 0, stories = [], timer = null, paused = false, startedAt = 0, elapsed = 0, duration = 5000;
  const bars = h('div', { class: 'story-bars' });
  const stage = h('div', { class: 'story-stage' });
  const headAv = h('div');
  const headName = h('strong');
  const headTime = h('span', { class: 'small' });
  const footer = h('div', { class: 'story-foot' });
  const overlay = h('div', { class: 'story-overlay' },
    bars,
    h('div', { class: 'story-head' }, headAv, headName, headTime, h('span', { class: 'grow' }),
      h('button', { class: 'icon-btn light', 'aria-label': 'Close', onclick: close }, icon('x', 26))),
    stage, footer);
  document.body.append(overlay);

  const tapZone = (e) => {
    if (e.target.closest('.story-foot, .story-head')) return;
    const x = e.clientX / window.innerWidth;
    x < 0.33 ? prev() : next();
  };
  stage.addEventListener('click', tapZone);
  stage.addEventListener('pointerdown', () => pause(true));
  stage.addEventListener('pointerup', () => pause(false));

  function close() { clearTimeout(timer); overlay.remove(); onClose && onClose(); }
  function pause(on) {
    const v = stage.querySelector('video');
    if (on && !paused) { paused = true; clearTimeout(timer); elapsed += Date.now() - startedAt; v?.pause(); bars.classList.add('paused'); }
    else if (!on && paused) { paused = false; startedAt = Date.now(); v?.play().catch(() => {}); bars.classList.remove('paused'); schedule(duration - elapsed); }
  }
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(next, Math.max(50, ms)); }
  async function loadAuthor() {
    const a = authors[ai];
    const { data, error } = a.highlight
      ? await sb.rpc('highlight_stories', { p_highlight: a.highlight.id })
      : await sb.from('stories').select('id,author_id,media_path,media_type,created_at')
          .eq('author_id', a.author_id).gt('expires_at', new Date().toISOString()).order('created_at');
    if (error) { fail(error); return close(); }
    stories = data;
    if (!stories.length) return nextAuthor();
    await signUrls(stories.map(s => s.media_path));
    headAv.replaceChildren(avatar(a.avatar_path, 32));
    headName.textContent = a.highlight ? a.highlight.title : a.username;
    bars.replaceChildren(...stories.map(() => h('div', { class: 'bar' }, h('i'))));
    show();
  }
  async function show() {
    const s = stories[si];
    elapsed = 0; paused = false;
    headTime.textContent = timeAgo(s.created_at);
    [...bars.children].forEach((b, i) => { b.className = 'bar' + (i < si ? ' done' : i === si ? ' active' : ''); });
    const url = await mediaUrl(s.media_path);
    let el;
    if (s.media_type === 'video') {
      el = h('video', { src: url, playsinline: true, autoplay: true });
      el.onloadedmetadata = () => { duration = Math.min(60000, (el.duration || 15) * 1000); setBarDuration(); startedAt = Date.now(); schedule(duration); };
      el.play().catch(() => { el.muted = true; el.play().catch(() => {}); });
    } else {
      el = h('img', { src: url, alt: '' });
      duration = 5000; setBarDuration(); startedAt = Date.now(); schedule(duration);
    }
    stage.replaceChildren(el);
    renderFooter(s);
    if (!authors[ai].highlight && s.author_id !== state.me.id && !state.me.ghost_mode) {
      sb.from('story_views').upsert({ story_id: s.id }, { onConflict: 'story_id,viewer_id', ignoreDuplicates: true }).then(() => {});
    }
  }
  function setBarDuration() { const b = bars.children[si]; if (b) b.style.setProperty('--d', duration + 'ms'); }
  function renderFooter(s) {
    const hl = authors[ai].highlight;
    if (hl) {
      footer.replaceChildren(...(hl.owner_id === state.me.id ? [
        h('button', { class: 'btn ghost light', onclick: () => { close(); authors[ai].onEdit?.(); } }, icon('edit', 18), ' Edit highlight'),
        h('button', { class: 'btn ghost light', onclick: async () => {
          pause(true);
          if (!await confirmDialog(`Delete the highlight "${hl.title}"? The stories themselves are kept.`, 'Delete')) return pause(false);
          const { error } = await sb.from('highlights').delete().eq('id', hl.id);
          if (error) return fail(error);
          toast('Highlight deleted'); close();
        } }, icon('trash', 18), ' Delete')] : []));
      return;
    }
    if (s.author_id === state.me.id) {
      footer.replaceChildren(
        h('button', { class: 'btn ghost light', onclick: () => viewers(s) }, icon('eye', 18), ' Viewers'),
        h('button', { class: 'btn ghost light', onclick: async () => {
          pause(true);
          if (!await confirmDialog('Delete this story?', 'Delete')) return pause(false);
          const { error } = await sb.from('stories').delete().eq('id', s.id);
          if (error) return fail(error);
          sb.storage.from('media').remove([s.media_path]);
          stories.splice(si, 1);
          if (!stories.length) return close();
          si = Math.min(si, stories.length - 1);
          bars.lastChild?.remove(); show();
        } }, icon('trash', 18), ' Delete'));
    } else {
      const input = h('input', { class: 'input dark', placeholder: 'Reply to ' + authors[ai].username + '...', maxlength: 500 });
      input.onfocus = () => pause(true); input.onblur = () => pause(false);
      const form = h('form', { class: 'row gap-s grow' }, input, h('button', { class: 'icon-btn light', type: 'submit' }, icon('send', 22)));
      form.onsubmit = async (e) => {
        e.preventDefault();
        const text = input.value.trim(); if (!text) return;
        const { data: conv, error } = await sb.rpc('start_direct', { p_other: s.author_id });
        if (error) return fail(error);
        const { error: e2 } = await sb.from('messages').insert({ conversation_id: conv, body: 'Replied to your story: ' + text });
        if (e2) return fail(e2);
        input.value = ''; input.blur(); toast('Reply sent');
      };
      footer.replaceChildren(form);
    }
  }
  async function viewers(s) {
    pause(true);
    const list = h('div', { class: 'list' }, h('div', { class: 'spinner' }));
    modal('Viewers', list, { onClose: () => pause(false) });
    const { data, error } = await sb.from('story_views').select('viewed_at,profiles(id,username,full_name,avatar_path)')
      .eq('story_id', s.id).order('viewed_at', { ascending: false });
    if (error) return fail(error);
    list.replaceChildren(...(data.length ? data.map(v => userRow(v.profiles, h('span', { class: 'muted small' }, timeAgo(v.viewed_at))))
      : [h('p', { class: 'muted center' }, 'No viewers yet')]));
  }
  function next() { if (si < stories.length - 1) { si++; show(); } else nextAuthor(); }
  function prev() { if (si > 0) { si--; show(); } else if (ai > 0) { ai--; si = 0; loadAuthor(); } }
  function nextAuthor() { if (ai < authors.length - 1) { ai++; si = 0; loadAuthor(); } else close(); }
  loadAuthor();
}

// ---------- create ----------
export async function viewCreate(root, cleanups, mode = 'post') {
  const modes = [['post', 'Post'], ['story', 'Story'], ['reel', 'Reel'], ['note', 'Note']];
  root.append(h('div', { class: 'seg' }, modes.map(([k, label]) =>
    h('a', { href: '#/create/' + k, class: k === mode ? 'on' : '' }, label))));
  const body = h('div', { class: 'pad' });
  root.append(body);
  if (mode === 'note') return createNote(body, cleanups);

  const multi = mode === 'post';
  const accept = mode === 'reel' ? 'video/*' : 'image/*,video/*';
  let files = [];
  const previews = h('div', { class: 'previews' });
  const picker = h('input', { type: 'file', accept, multiple: multi, class: 'hidden' });
  const pick = h('button', { class: 'drop', onclick: () => picker.click() }, icon(mode === 'reel' ? 'reels' : 'image', 36),
    h('strong', {}, mode === 'reel' ? 'Choose a video' : multi ? 'Choose photos or videos (up to 10)' : 'Choose a photo or video'),
    h('span', { class: 'muted small' }, 'Max 50 MB per file'));
  const caption = mode === 'story' ? null : h('textarea', { class: 'input', rows: 3, maxlength: 2200, placeholder: 'Write a caption...' });
  const shareBtn = h('button', { class: 'btn primary block', disabled: true }, mode === 'story' ? 'Share to your story' : 'Share');
  body.append(pick, picker, previews, caption, shareBtn);

  picker.onchange = () => {
    const chosen = [...picker.files].filter(f => mode === 'reel' ? kindOf(f) === 'video' : ['image', 'video'].includes(kindOf(f)));
    if (chosen.length !== picker.files.length) toast('Some files were skipped (unsupported type)', 'error');
    files = multi ? [...files, ...chosen].slice(0, 10) : chosen.slice(0, 1);
    renderPreviews();
  };
  function renderPreviews() {
    previews.replaceChildren(...files.map((f, i) => {
      const u = URL.createObjectURL(f);
      cleanups.push(() => URL.revokeObjectURL(u));
      const el = kindOf(f) === 'video' ? h('video', { src: u, muted: true, playsinline: true, loop: true, autoplay: true }) : h('img', { src: u, alt: '' });
      return h('div', { class: 'preview' }, el, h('button', { class: 'icon-btn light remove', 'aria-label': 'Remove', onclick: () => { files.splice(i, 1); renderPreviews(); } }, icon('x', 16)));
    }));
    shareBtn.disabled = !files.length;
  }
  shareBtn.onclick = async () => {
    try {
      const media = [];
      for (let i = 0; i < files.length; i++) {
        busy(shareBtn, true, `Uploading ${i + 1} of ${files.length}...`);
        media.push({ path: await uploadFile(files[i]), type: kindOf(files[i]) });
      }
      busy(shareBtn, true, 'Publishing...');
      let error;
      if (mode === 'story') ({ error } = await sb.from('stories').insert({ media_path: media[0].path, media_type: media[0].type }));
      else ({ error } = await sb.from('posts').insert({ kind: mode, caption: caption.value.trim(), media }));
      if (error) { await sb.storage.from('media').remove(media.map(m => m.path)); throw error; }
      toast(mode === 'story' ? 'Added to your story' : mode === 'reel' ? 'Reel shared' : 'Post shared');
      go(mode === 'reel' ? '#/reels' : '#/');
    } catch (e) { busy(shareBtn, false); fail(e); }
  };
}

async function createNote(body, cleanups) {
  const current = h('div');
  body.append(current);
  const { data: existing } = await sb.from('notes').select('*').eq('author_id', state.me.id).gt('expires_at', new Date().toISOString()).maybeSingle();
  if (existing) current.append(h('div', { class: 'card' },
    h('div', { class: 'muted small' }, 'Your current note · expires in ' + Math.max(1, Math.round((new Date(existing.expires_at) - Date.now()) / 3600000)) + 'h'),
    noteContent(existing),
    h('button', { class: 'btn ghost danger-text', onclick: async () => {
      const { error } = await sb.from('notes').delete().eq('id', existing.id);
      if (error) return fail(error);
      sb.storage.from('media').remove([existing.image_path, existing.audio_path].filter(Boolean));
      current.replaceChildren(); toast('Note deleted');
    } }, 'Delete note')));

  const text = h('input', { class: 'input', maxlength: 60, placeholder: 'Share a thought... (60 characters)' });
  const counter = h('span', { class: 'muted small' }, '0/60');
  text.oninput = () => counter.textContent = text.value.length + '/60';
  let image = null, audio = null;
  const imgPick = h('input', { type: 'file', accept: 'image/*', class: 'hidden' });
  const audPick = h('input', { type: 'file', accept: 'audio/*', class: 'hidden' });
  const attach = h('div', { class: 'note-attach' });
  const audioTitle = h('input', { class: 'input', maxlength: 80, placeholder: 'Song or audio title (optional)' });
  const recBtn = h('button', { class: 'btn ghost' }, icon('mic', 18), ' Record');
  let recorder = null;
  recBtn.onclick = async () => {
    try {
      if (!recorder) {
        recorder = await createRecorder(); recorder.start();
        recBtn.replaceChildren(icon('stop', 18), ' Stop recording'); recBtn.classList.add('recording');
        cleanups.push(() => recorder?.cancel());
      } else {
        audio = await recorder.stop(); recorder = null;
        recBtn.replaceChildren(icon('mic', 18), ' Record'); recBtn.classList.remove('recording');
        if (!audioTitle.value) audioTitle.value = 'Voice note';
        renderAttach();
      }
    } catch (e) { fail(e); recorder = null; }
  };
  imgPick.onchange = () => { image = imgPick.files[0] || null; renderAttach(); };
  audPick.onchange = () => { audio = audPick.files[0] || null; if (audio && !audioTitle.value) audioTitle.value = audio.name.replace(/\.[^.]+$/, ''); renderAttach(); };
  function renderAttach() {
    attach.replaceChildren(
      image ? h('div', { class: 'preview small' }, h('img', { src: URL.createObjectURL(image), alt: '' }),
        h('button', { class: 'icon-btn light remove', onclick: () => { image = null; renderAttach(); } }, icon('x', 14))) : null,
      audio ? h('div', { class: 'row gap-s' }, h('audio', { controls: true, src: URL.createObjectURL(audio) }),
        h('button', { class: 'icon-btn', onclick: () => { audio = null; renderAttach(); } }, icon('x', 16))) : null);
  }
  const share = h('button', { class: 'btn primary block' }, 'Share note');
  share.onclick = async () => {
    if (!text.value.trim() && !image && !audio) return toast('Add text, a picture or audio', 'error');
    try {
      busy(share, true, 'Uploading...');
      const row = { body: text.value.trim() };
      if (image) row.image_path = await uploadFile(image);
      if (audio) { row.audio_path = await uploadFile(audio); row.audio_title = audioTitle.value.trim() || null; }
      busy(share, true, 'Sharing...');
      const { error } = await sb.from('notes').insert(row);
      if (error) throw error;
      if (existing) sb.storage.from('media').remove([existing.image_path, existing.audio_path].filter(Boolean));
      toast('Note shared for 24 hours'); go('#/inbox');
    } catch (e) { busy(share, false); fail(e); }
  };
  body.append(h('div', { class: 'card col gap' },
    h('div', { class: 'row between' }, h('strong', {}, 'New note'), counter), text,
    h('div', { class: 'row gap-s wrap' },
      h('button', { class: 'btn ghost', onclick: () => imgPick.click() }, icon('image', 18), ' Picture'),
      h('button', { class: 'btn ghost', onclick: () => audPick.click() }, icon('music', 18), ' Song / audio file'),
      recBtn),
    imgPick, audPick, attach, audioTitle, share,
    h('p', { class: 'muted small' }, 'Notes appear at the top of Messages for your followers and disappear after 24 hours. Sharing a new note replaces the current one.')));
}

export function noteContent(n) {
  return h('div', { class: 'note-content' },
    n.body ? h('p', { class: 'note-text' }, n.body) : null,
    n.image_path ? mediaEl({ path: n.image_path, type: 'image' }, { cls: 'note-img' }) : null,
    n.audio_path ? h('div', { class: 'col gap-s' }, h('span', { class: 'row gap-s small' }, icon('music', 16), n.audio_title || 'Audio'),
      mediaEl({ path: n.audio_path, type: 'audio' })) : null);
}
