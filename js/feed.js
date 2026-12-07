// Feed, posts, comments, reels, stories, create (post / story / reel / note).
import { filterCss, startCreate } from './create.js';
import { sb, state, h, icon, go, toast, fail, modal, sheet, confirmDialog, busy, timeAgo, plural, compact,
  avatar, mediaEl, mediaUrl, signUrls, videoObserver, searchUsers, userRow } from './core.js';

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
// Pick a chat (recent ones, or search people) and send something into it
export function sendToChats(fields, what = 'this') {
  const results = h('div', { class: 'list' });
  const input = h('input', { type: 'search', placeholder: 'Search people', class: 'input' });
  const m = modal('Send to', [input, results]);
  const sent = new Set();
  async function send(convId, label, btn) {
    if (sent.has(convId)) return;
    busy(btn, true, '...');
    const { error } = await sb.from('messages').insert({ conversation_id: convId, ...fields });
    if (error) { busy(btn, false); return fail(error); }
    sent.add(convId); btn.textContent = 'Sent'; btn.disabled = true; btn.classList.remove('primary');
    toast('Sent to ' + label);
  }
  async function showRecent() {
    const { data, error } = await sb.rpc('get_inbox');
    if (error) return fail(error);
    const rows = data.filter(c => c.my_status === 'accepted' && !c.is_locked).slice(0, 20);
    results.replaceChildren(...rows.map(c => {
      const name = c.is_group ? (c.title || c.member_names) : c.peer_username;
      const btn = h('button', { class: 'btn primary small', onclick: () => send(c.conversation_id, name, btn) }, 'Send');
      return h('div', { class: 'user-row' }, c.is_group ? h('div', { class: 'av empty group', style: 'width:44px;height:44px' }, icon('users', 22)) : avatar(c.peer_avatar, 44),
        h('div', { class: 'grow strong' }, name), btn);
    }));
    if (!rows.length) results.append(h('p', { class: 'muted center' }, `Search for someone to send ${what} to`));
  }
  input.addEventListener('input', async () => {
    if (!input.value.trim()) return showRecent();
    try {
      const users = await searchUsers(input.value);
      results.replaceChildren(...users.map(u => { const btn = h('button', { class: 'btn primary small', onclick: async () => {
        const { data, error } = await sb.rpc('start_direct', { p_other: u.id });
        if (error) return fail(error);
        send(data, u.username, btn);
      } }, 'Send'); return userRow(u, btn); }));
    } catch (e) { fail(e); }
  });
  showRecent();
}
export function shareToDM(p) { sendToChats({ shared_post_id: p.id }, 'this post'); }

// ---------- views ----------
export const FEEDS = {
  following: { label: 'Following', ic: 'home', desc: 'Everyone you follow' },
  favorites: { label: 'Favorites', ic: 'star', desc: 'People you starred' },
  close: { label: 'Close friends', ic: 'star', desc: 'Your close friends list' },
  friends: { label: 'Friends', ic: 'users', desc: 'People who follow you back' },
};

export async function viewFeed(root, cleanups, scope) {
  if (scope && FEEDS[scope]) {
    const f = FEEDS[scope];
    const list = h('div', { class: 'posts' });
    root.append(h('div', { class: 'feed-banner ' + scope },
      h('span', { class: 'feed-banner-ic' }, icon(f.ic, 18)),
      h('div', { class: 'grow' }, h('strong', {}, f.label), h('div', { class: 'small' }, f.desc + ' · posts and reels')),
      scope === 'favorites' ? h('button', { class: 'feed-banner-btn', onclick: () => manageFavorites().then(() => go(location.hash)) }, 'Edit') : null,
      scope === 'close' ? h('button', { class: 'feed-banner-btn', onclick: async () => { const m = await import('./create.js'); await m.manageCloseFriends(); go(location.hash); } }, 'Edit') : null,
      h('button', { class: 'feed-banner-x', 'aria-label': 'Back to Following', onclick: () => go('#/feed') }, icon('x', 16))), list);
    const empty = {
      favorites: ['No posts from favorites yet', 'Star people from their profile, or tap Edit to choose your favorites.'],
      close: ['No posts from close friends yet', 'Add people to your close friends list with Edit.'],
      friends: ['No posts from friends yet', 'Friends are people you follow who also follow you back.'],
    }[scope];
    paginate(list, scope, { cleanups, onEmpty: () => list.append(h('div', { class: 'empty-feed' }, h('strong', {}, empty[0]), h('p', { class: 'muted' }, empty[1]))) })();
    return;
  }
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

// Menu opened by tapping the app name outside Messages
export function openFeedMenu() {
  const current = (location.hash.match(/^#\/feed\/(\w+)/) || [])[1] || 'following';
  const close = () => wrap.remove();
  const item = (key) => {
    const f = FEEDS[key];
    return h('button', { class: 'fm-item ' + key + (current === key ? ' on' : ''), onclick: () => { close(); go(key === 'following' ? '#/feed' : '#/feed/' + key); } },
      h('span', { class: 'fm-ic' }, icon(f.ic, 20)),
      h('div', { class: 'grow' }, h('strong', {}, f.label), h('div', { class: 'small muted' }, f.desc)),
      current === key ? icon('check', 18) : null);
  };
  const wrap = h('div', { class: 'fm-wrap', onclick: (e) => { if (e.target === wrap) close(); } },
    h('div', { class: 'fm' }, ...Object.keys(FEEDS).map(item),
      h('div', { class: 'fm-foot' },
        h('button', { class: 'link-btn small', onclick: () => { close(); manageFavorites(); } }, 'Edit favorites'),
        h('button', { class: 'link-btn small', onclick: async () => { close(); (await import('./create.js')).manageCloseFriends(); } }, 'Edit close friends'))));
  document.body.append(wrap);
  window.addEventListener('hashchange', close, { once: true });
}

export function manageFavorites() {
  return new Promise(async (resolve) => {
    const list = h('div', { class: 'list' }, h('div', { class: 'spinner' }));
    const q = h('input', { type: 'search', class: 'input', placeholder: 'Search people to add' });
    const results = h('div', { class: 'list' });
    modal('Favorites', [h('p', { class: 'muted small' }, 'Posts from favorites show in the Favorites feed. People are not told you added them.'),
      q, results, h('h4', {}, 'Your favorites'), list], { onClose: () => resolve() });
    let ids = new Set();
    async function load() {
      const { data, error } = await sb.from('favorites').select('user_id, profiles!favorites_user_id_fkey(id,username,full_name,avatar_path)').eq('owner_id', state.me.id).order('created_at', { ascending: false });
      if (error) return fail(error);
      ids = new Set(data.map(r => r.user_id));
      await signUrls(data.map(r => r.profiles.avatar_path));
      list.replaceChildren(...(data.length ? data.map(r => userRow(r.profiles, h('button', { class: 'btn ghost small', onclick: async () => {
        const { error: e2 } = await sb.from('favorites').delete().eq('owner_id', state.me.id).eq('user_id', r.user_id);
        if (e2) return fail(e2); load(); search();
      } }, 'Remove'))) : [h('p', { class: 'muted center' }, 'No favorites yet')]));
    }
    async function search() {
      if (!q.value.trim()) return results.replaceChildren();
      try {
        const users = await searchUsers(q.value, 10);
        await signUrls(users.map(u => u.avatar_path));
        results.replaceChildren(...users.map(u => userRow(u, ids.has(u.id) ? h('span', { class: 'muted small' }, 'Added') : h('button', { class: 'btn primary small', onclick: async () => {
          const { error } = await sb.from('favorites').insert({ user_id: u.id });
          if (error) return fail(error); load(); search();
        } }, 'Add'))));
      } catch (e) { fail(e); }
    }
    let t; q.oninput = () => { clearTimeout(t); t = setTimeout(search, 300); };
    load();
  });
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
const REEL_PREFS_KEY = 'lumen.reels';
function reelPrefs() {
  try { return { sound: false, autoscroll: false, speed: 1, ...JSON.parse(localStorage.getItem(REEL_PREFS_KEY) || '{}') }; }
  catch { return { sound: false, autoscroll: false, speed: 1 }; }
}
function saveReelPrefs(p) { try { localStorage.setItem(REEL_PREFS_KEY, JSON.stringify(p)); } catch {} }

export async function viewReels(root, cleanups) {
  document.body.classList.add('immersive');
  cleanups.push(() => document.body.classList.remove('immersive'));
  const prefs = reelPrefs();
  if (state.reelsMuted === undefined) state.reelsMuted = !prefs.sound;
  const list = h('div', { class: 'reels' });
  const ctx = { list, prefs, seen: new Set() };
  root.append(h('div', { class: 'reels-top' },
    h('button', { class: 'reels-back', 'aria-label': 'Back to messages', onclick: () => go('#/inbox') }, icon('back', 26)),
    h('strong', {}, 'Reels')), list);
  const more = paginate(list, 'reels', { cleanups, pageSize: 6, render: (p) => reelCard(p, ctx), onEmpty: () =>
    list.append(h('div', { class: 'reel empty' }, h('p', {}, 'No reels yet. Create the first one.'),
      h('button', { class: 'btn primary', onclick: () => startCreate('reel') }, 'Create a reel'))) });
  more();
}

function reelCard(p, ctx) {
  ctx.seen.add(p.id);
  const item = p.media[0];
  const v = h('video', { playsinline: true, loop: !ctx.prefs.autoscroll, preload: 'metadata', class: 'reel-video' });
  v.muted = state.reelsMuted ?? true;
  v.playbackRate = ctx.prefs.speed;
  v.addEventListener('play', () => { v.playbackRate = ctx.prefs.speed; });
  mediaUrl(item.path).then(u => { v.src = u; });
  videoObserver.observe(v);
  v.addEventListener('ended', () => {
    if (!ctx.prefs.autoscroll) return;
    const next = card.nextElementSibling;
    if (next) ctx.list.scrollTo({ top: next.offsetTop, behavior: 'smooth' }); else { v.currentTime = 0; v.play(); }
  });

  const muteBtn = h('button', { class: 'reel-mute', 'aria-label': 'Sound' }, icon(v.muted ? 'mute' : 'volume', 18));
  muteBtn.onclick = (e) => {
    e.stopPropagation(); v.muted = !v.muted; state.reelsMuted = v.muted;
    ctx.list.querySelectorAll('.reel-video').forEach(x => { x.muted = v.muted; });
    ctx.list.querySelectorAll('.reel-mute').forEach(b => b.replaceChildren(icon(v.muted ? 'mute' : 'volume', 18)));
  };
  const pauseIc = h('div', { class: 'reel-paused' }, icon('play', 54));

  // one side action: icon + optional count
  const action = (name, label, onclick, count) => {
    const n = count === undefined ? null : h('span', { class: 'ra-n' }, compact(count));
    const b = h('button', { class: 'ra', 'aria-label': label, title: label, onclick }, h('span', { class: 'ra-ic' }, icon(name, 28)), n);
    b.setCount = (c) => { if (n) n.textContent = compact(c); };
    return b;
  };

  const likeBtn = action('heart', 'Like', () => toggleLike(), p.like_count);
  const commentBtn = action('comment', 'Comments', () => openReelComments(p, commentBtn), p.comment_count);
  const repostBtn = action('repost', 'Repost', () => toggleRepost(), p.repost_count || 0);
  const shareBtn = action('send', 'Share', () => shareReel(p));
  const saveBtn = action('bookmark', 'Save', () => toggleSave());
  const feedbackBtn = action('flag', 'Interested, not interested or report', () => reelFeedback(p, card, ctx));
  const dotsBtn = action('more', 'Reel settings', () => reelSettings(p, card, ctx, v, captionEl));
  const paint = () => {
    likeBtn.classList.toggle('on', !!p.liked); likeBtn.classList.toggle('liked', !!p.liked); likeBtn.setCount(p.like_count);
    repostBtn.classList.toggle('on', !!p.reposted); repostBtn.classList.toggle('reposted', !!p.reposted); repostBtn.setCount(p.repost_count || 0);
    saveBtn.classList.toggle('on', !!p.saved); saveBtn.classList.toggle('saved', !!p.saved);
  };
  paint();
  const pop = (b) => { b.classList.remove('pop'); void b.offsetWidth; b.classList.add('pop'); };

  async function toggleLike(force) {
    const was = !!p.liked;
    if (force && was) return;
    p.liked = !was; p.like_count += was ? -1 : 1; paint(); pop(likeBtn);
    const { error } = was ? await sb.from('likes').delete().eq('post_id', p.id).eq('user_id', state.me.id)
                          : await sb.from('likes').insert({ post_id: p.id });
    if (error) { p.liked = was; p.like_count += was ? 1 : -1; paint(); fail(error); }
  }
  async function toggleRepost() {
    const was = !!p.reposted;
    p.reposted = !was; p.repost_count = (p.repost_count || 0) + (was ? -1 : 1); paint(); pop(repostBtn);
    const { error } = was ? await sb.from('reposts').delete().eq('post_id', p.id).eq('user_id', state.me.id)
                          : await sb.from('reposts').insert({ post_id: p.id });
    if (error) { p.reposted = was; p.repost_count += was ? 1 : -1; paint(); return fail(error); }
    toast(was ? 'Removed from your reposts' : 'Reposted to your profile');
  }
  async function toggleSave() {
    const was = !!p.saved;
    p.saved = !was; paint(); pop(saveBtn);
    const { error } = was ? await sb.from('saves').delete().eq('post_id', p.id).eq('user_id', state.me.id)
                          : await sb.from('saves').insert({ post_id: p.id });
    if (error) { p.saved = was; paint(); return fail(error); }
    toast(was ? 'Removed from saved' : 'Saved');
  }

  // tap: pause/play, double tap: like with a heart burst
  let lastTap = 0, tapTimer = null;
  v.addEventListener('click', (e) => {
    const now = Date.now();
    if (now - lastTap < 280) {
      clearTimeout(tapTimer); lastTap = 0;
      toggleLike(true);
      const heart = icon('heart', 110, 'burst');
      heart.style.left = e.offsetX + 'px'; heart.style.top = e.offsetY + 'px';
      card.append(heart); setTimeout(() => heart.remove(), 850);
      return;
    }
    lastTap = now;
    tapTimer = setTimeout(() => {
      if (v.paused) { v.play(); card.classList.remove('paused'); } else { v.pause(); card.classList.add('paused'); }
    }, 280);
  });

  const captionEl = h('p', { class: 'reel-caption' }, p.caption || '');
  captionEl.onclick = () => captionEl.classList.toggle('open');
  const card = h('section', { class: 'reel', 'data-id': p.id }, v, pauseIc,
    h('div', { class: 'reel-side' }, dotsBtn, likeBtn, commentBtn, repostBtn, shareBtn, saveBtn, feedbackBtn),
    muteBtn,
    h('div', { class: 'reel-info' },
      h('div', { class: 'row gap-s reel-who' },
        h('a', { href: '#/u/' + p.username, class: 'row gap-s' }, avatar(p.avatar_path, 32), h('strong', {}, p.username)),
        reelFollowBtn(p, ctx)),
      p.caption ? captionEl : null));
  return card;
}

// Follow button next to the creator's name, kept in sync across all their reels on screen
function reelFollowBtn(p, ctx) {
  if (p.author_id === state.me.id) return null;
  ctx.follow = ctx.follow || new Map();
  const btn = h('button', { class: 'reel-follow', 'data-author': p.author_id, hidden: true });
  const paintAll = (st) => ctx.list.querySelectorAll(`.reel-follow[data-author="${p.author_id}"]`).forEach(b => paint(b, st));
  function paint(b, st) {
    b.dataset.state = st || '';
    b.hidden = st === 'accepted' && !b.dataset.justFollowed;
    b.textContent = st === 'accepted' ? 'Following' : st === 'pending' ? 'Requested' : 'Follow';
    b.classList.toggle('on', !!st);
  }
  if (!ctx.follow.has(p.author_id)) {
    ctx.follow.set(p.author_id, sb.from('follows').select('status').eq('follower_id', state.me.id).eq('following_id', p.author_id).maybeSingle()
      .then(({ data }) => data?.status || null));
  }
  ctx.follow.get(p.author_id).then(st => paint(btn, st));
  btn.onclick = async (e) => {
    e.stopPropagation();
    const st = btn.dataset.state;
    btn.disabled = true;
    if (st) {
      if (st === 'accepted' && !await confirmDialog(`Unfollow ${p.username}?`, 'Unfollow')) { btn.disabled = false; return; }
      const { error } = await sb.from('follows').delete().eq('follower_id', state.me.id).eq('following_id', p.author_id);
      btn.disabled = false;
      if (error) return fail(error);
      ctx.follow.set(p.author_id, Promise.resolve(null)); paintAll(null);
    } else {
      const { data, error } = await sb.from('follows').insert({ follower_id: state.me.id, following_id: p.author_id }).select('status').single();
      btn.disabled = false;
      if (error) return fail(error);
      ctx.list.querySelectorAll(`.reel-follow[data-author="${p.author_id}"]`).forEach(b => { b.dataset.justFollowed = '1'; });
      ctx.follow.set(p.author_id, Promise.resolve(data.status)); paintAll(data.status);
      toast(data.status === 'pending' ? 'Follow request sent' : 'Following ' + p.username);
    }
  };
  return btn;
}

async function openReelComments(p, countBtn) {
  const list = h('div', { class: 'comments reel-comments' }, h('div', { class: 'spinner' }));
  const input = h('input', { class: 'input grow', placeholder: 'Add a comment...', maxlength: 1000 });
  const btn = h('button', { class: 'link-btn strong', type: 'submit' }, 'Post');
  const form = h('form', { class: 'reel-comment-form' }, avatar(state.me.avatar_path, 32), input, btn);
  modal('Comments', [list, form]);
  form.onsubmit = async (e) => {
    e.preventDefault();
    const body = input.value.trim(); if (!body) return;
    busy(btn, true, '...');
    const { data: c, error } = await sb.from('comments').insert({ post_id: p.id, body })
      .select('id,body,created_at,author_id,profiles(username,avatar_path)').single();
    busy(btn, false);
    if (error) return fail(error);
    input.value = ''; list.querySelector('.muted.center')?.remove();
    list.append(commentRow(c, p)); list.scrollTop = list.scrollHeight;
    p.comment_count++; countBtn.setCount(p.comment_count);
  };
  const { data: cs, error } = await sb.from('comments').select('id,body,created_at,author_id,profiles(username,avatar_path)')
    .eq('post_id', p.id).order('created_at').limit(500);
  if (error) return fail(error);
  await signUrls(cs.map(c => c.profiles.avatar_path));
  list.replaceChildren(...(cs.length ? cs.map(c => commentRow(c, p)) : [h('p', { class: 'muted center' }, 'No comments yet. Start the conversation.')]));
  setTimeout(() => input.focus(), 50);
}

function reelLink(p) { return location.origin + location.pathname + '#/p/' + p.id; }
function shareReel(p) {
  const acts = [
    { label: 'Send in a chat', run: () => shareToDM(p) },
    { label: 'Copy link', run: async () => {
      try { await navigator.clipboard.writeText(reelLink(p)); toast('Link copied'); }
      catch { toast('Could not copy the link', 'error'); }
    } },
  ];
  if (navigator.share) acts.push({ label: 'Share to another app', run: () => navigator.share({ title: p.username + ' on Lumen', text: p.caption?.slice(0, 100) || '', url: reelLink(p) }).catch(() => {}) });
  sheet('Share', acts);
}

function removeReel(card, ctx) {
  card.classList.add('leaving');
  const next = card.nextElementSibling;
  setTimeout(() => {
    card.remove();
    if (next) ctx.list.scrollTo({ top: next.offsetTop - ctx.list.offsetTop, behavior: 'instant' });
  }, 320);
}

function reelFeedback(p, card, ctx) {
  const mine = p.author_id === state.me.id;
  const acts = [];
  if (!mine) {
    acts.push({ label: 'Interested — show more like this', run: async () => {
      const { error } = await sb.from('reel_feedback').upsert({ post_id: p.id, interested: true });
      if (error) return fail(error);
      // Bring more reels from this creator right after this one
      const { data } = await sb.rpc('feed_posts', { p_scope: 'user_reels', p_limit: 6, p_user: p.author_id });
      const fresh = (data || []).filter(r => !ctx.seen.has(r.id)).slice(0, 3);
      await signUrls(fresh.flatMap(r => [r.avatar_path, ...r.media.map(m => m.path)]));
      let after = card;
      for (const r of fresh) { const c = reelCard(r, ctx); after.after(c); after = c; }
      toast(fresh.length ? `Added ${fresh.length} more from ${p.username}` : 'Got it. You will see more like this');
    } });
    acts.push({ label: 'Not interested', run: async () => {
      const { error } = await sb.from('reel_feedback').upsert({ post_id: p.id, interested: false });
      if (error) return fail(error);
      removeReel(card, ctx);
      toast('You will see fewer reels like this');
    } });
    acts.push({ label: 'Report', danger: true, run: () => reportReel(p, card, ctx) });
  } else {
    acts.push({ label: 'This is your reel. Use the three dots to edit or delete it.', run: () => {} });
  }
  sheet(acts);
}

const REPORT_REASONS = [
  ['spam', 'Spam'], ['scam', 'Scam or fraud'], ['nudity', 'Nudity or sexual content'], ['violence', 'Violence or dangerous acts'],
  ['hate', 'Hate speech or symbols'], ['bullying', 'Bullying or harassment'], ['false_info', 'False information'],
  ['self_harm', 'Suicide or self-injury'], ['ip', 'Intellectual property'], ['other', 'Something else'],
];
function reportReel(p, card, ctx) {
  const m = modal('Why are you reporting this reel?', h('div', { class: 'sheet' }, REPORT_REASONS.map(([k, label]) =>
    h('button', { class: 'sheet-item', onclick: () => { m.close(); confirmReport(k, label); } }, label))));
  function confirmReport(reason, label) {
    const details = h('textarea', { rows: 3, maxlength: 500, placeholder: 'Add details (optional)' });
    const send = h('button', { class: 'btn danger block' }, 'Submit report');
    const m2 = modal('Report: ' + label, [h('p', { class: 'muted small' }, 'Your report is private. The person who posted this will not know who reported it.'), details, send]);
    send.onclick = async () => {
      busy(send, true);
      const { error } = await sb.from('reports').insert({ post_id: p.id, reason, details: details.value.trim() || null });
      busy(send, false);
      if (error && error.code !== '23505') return fail(error);
      m2.close(); removeReel(card, ctx);
      toast('Thanks for reporting. This reel is hidden for you.');
    };
  }
}

function reelSettings(p, card, ctx, v, captionEl) {
  const prefs = ctx.prefs;
  const toggle = (label, key, after) => {
    const sw = h('input', { type: 'checkbox', class: 'switch' }); sw.checked = !!prefs[key];
    sw.onchange = () => { prefs[key] = sw.checked; saveReelPrefs(prefs); after?.(); };
    return h('label', { class: 'rs-row' }, h('span', { class: 'grow' }, label), sw);
  };
  const speeds = h('div', { class: 'rs-speeds' }, [0.5, 1, 1.5, 2].map(sp =>
    h('button', { class: 'cat-chip' + (prefs.speed === sp ? ' on' : ''), onclick: () => {
      prefs.speed = sp; saveReelPrefs(prefs);
      ctx.list.querySelectorAll('.reel-video').forEach(x => { x.playbackRate = sp; });
      speeds.querySelectorAll('.cat-chip').forEach(c => c.classList.toggle('on', c.textContent === sp + 'x'));
    } }, sp + 'x')));
  const mine = p.author_id === state.me.id;
  const body = h('div', { class: 'rs' },
    toggle('Sound on when reels open', 'sound', () => {
      state.reelsMuted = !prefs.sound;
      ctx.list.querySelectorAll('.reel-video').forEach(x => { x.muted = state.reelsMuted; });
      ctx.list.querySelectorAll('.reel-mute').forEach(b => b.replaceChildren(icon(state.reelsMuted ? 'mute' : 'volume', 18)));
    }),
    toggle('Auto-scroll to the next reel', 'autoscroll', () => ctx.list.querySelectorAll('.reel-video').forEach(x => { x.loop = !prefs.autoscroll; })),
    h('div', { class: 'rs-row col-start' }, h('span', {}, 'Playback speed'), speeds),
    h('div', { class: 'sheet' },
      h('button', { class: 'sheet-item', onclick: () => { m.close(); go('#/saved'); } }, 'Saved reels and posts'),
      h('button', { class: 'sheet-item', onclick: () => { m.close(); go('#/p/' + p.id); } }, 'Open this reel'),
      mine ? h('button', { class: 'sheet-item', onclick: () => { m.close(); editCaption(p, captionEl); } }, 'Edit caption') : null,
      mine ? h('button', { class: 'sheet-item danger', onclick: async () => {
        m.close();
        if (!await confirmDialog('Delete this reel? This cannot be undone.', 'Delete')) return;
        const { error } = await sb.from('posts').delete().eq('id', p.id);
        if (error) return fail(error);
        await sb.storage.from('media').remove(p.media.map(x => x.path));
        removeReel(card, ctx); toast('Reel deleted');
      } }, 'Delete reel') : null));
  const m = modal('Reel settings', body);
}

// ---------- saved ----------
export async function viewSaved(root, cleanups) {
  root.append(h('header', { class: 'page-head' },
    h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/') }, icon('back', 26)),
    h('strong', { class: 'grow center' }, 'Saved'), h('span', { style: 'width:40px' })));
  const list = h('div', { class: 'feed' });
  root.append(list);
  paginate(list, 'saved', { cleanups, onEmpty: () => list.append(h('div', { class: 'pick-empty' }, icon('bookmark', 40),
    h('strong', {}, 'Nothing saved yet'), h('p', { class: 'muted small' }, 'Tap the bookmark on a reel to keep it here. Only you can see what you save.'))) })();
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
  mineEl.onclick = () => mineActive ? openStories(order, 0, () => loadTray(tray)) : startCreate('story');
  tray.replaceChildren(mineEl, ...others.map(d => {
    const el = h('button', { class: 'tray-item' }, avatar(d.avatar_path, 62, 'ring ' + (d.has_unseen ? (d.has_close ? 'close' : 'new') : 'seen')),
      h('span', { class: 'small ellipsis' }, d.username));
    el.onclick = () => openStories(order, order.indexOf(d), () => loadTray(tray));
    return el;
  }));
}

export async function openStories(authors, startIdx, onClose) {
  let ai = startIdx, si = 0, stories = [], timer = null, paused = false, startedAt = 0, elapsed = 0, duration = 5000, musicEl = null;
  const headTag = h('div', { class: 'story-tags' });
  const stopMusic = () => { if (musicEl) { musicEl.pause(); musicEl.src = ''; musicEl = null; } };
  const bars = h('div', { class: 'story-bars' });
  const stage = h('div', { class: 'story-stage' });
  const headAv = h('div');
  const headName = h('strong');
  const headTime = h('span', { class: 'small' });
  const footer = h('div', { class: 'story-foot' });
  const overlay = h('div', { class: 'story-overlay' },
    bars,
    h('div', { class: 'story-head' }, headAv, h('div', { class: 'col min0' }, h('div', { class: 'row gap-s' }, headName, headTime), headTag), h('span', { class: 'grow' }),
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

  function close() { clearTimeout(timer); stopMusic(); overlay.remove(); onClose && onClose(); }
  function pause(on) {
    const v = stage.querySelector('video');
    if (on && !paused) { paused = true; clearTimeout(timer); elapsed += Date.now() - startedAt; v?.pause(); musicEl?.pause(); bars.classList.add('paused'); }
    else if (!on && paused) { paused = false; startedAt = Date.now(); v?.play().catch(() => {}); musicEl?.play().catch(() => {}); bars.classList.remove('paused'); schedule(duration - elapsed); }
  }
  function schedule(ms) { clearTimeout(timer); timer = setTimeout(next, Math.max(50, ms)); }
  async function loadAuthor() {
    const a = authors[ai];
    const { data, error } = a.highlight
      ? await sb.rpc('highlight_stories', { p_highlight: a.highlight.id })
      : await sb.from('stories').select('id,author_id,media_path,media_type,created_at,overlay_path,filter,music_path,music_title,audience')
          .eq('author_id', a.author_id).gt('expires_at', new Date().toISOString()).order('created_at');
    if (error) { fail(error); return close(); }
    stories = data;
    if (!stories.length) return nextAuthor();
    await signUrls(stories.flatMap(s => [s.media_path, s.overlay_path, s.music_path]));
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
    stopMusic();
    const url = await mediaUrl(s.media_path);
    const layered = !!(s.overlay_path || s.filter);
    let el;
    if (s.media_type === 'video') {
      el = h('video', { src: url, playsinline: true, autoplay: true });
      el.style.filter = filterCss(s.filter);
      if (s.music_path) el.muted = true;
      el.onloadedmetadata = () => { duration = Math.min(60000, (el.duration || 15) * 1000); setBarDuration(); startedAt = Date.now(); schedule(duration); };
      el.play().catch(() => { el.muted = true; el.play().catch(() => {}); });
    } else {
      el = h('img', { src: url, alt: '' });
      duration = s.music_path ? 15000 : 5000; setBarDuration(); startedAt = Date.now(); schedule(duration);
    }
    if (layered) {
      el = h('div', { class: 'story-frame' }, el, s.overlay_path ? h('img', { class: 'story-overlay-img', src: await mediaUrl(s.overlay_path), alt: '' }) : null);
    }
    if (s.music_path) {
      musicEl = new Audio(await mediaUrl(s.music_path));
      musicEl.loop = true;
      musicEl.play().catch(() => {});
    }
    headTag.replaceChildren(...[
      s.audience === 'close_friends' ? h('span', { class: 'cf-tag' }, icon('star', 11), 'Close friends') : null,
      s.music_path ? h('span', { class: 'music-tag' }, icon('music', 12), h('span', { class: 'ellipsis' }, s.music_title || 'Music')) : null].filter(Boolean));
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
          sb.storage.from('media').remove([s.media_path, s.overlay_path, s.music_path].filter(Boolean));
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
