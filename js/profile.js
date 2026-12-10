// Profile, edit profile, followers, search, notifications, settings, period tracker.
import { push } from './push.js';
import { userPins } from './pins.js';
import { userMusic } from './music.js';
import { sb, state, h, icon, go, toast, fail, modal, sheet, confirmDialog, busy, timeAgo, debounce,
  avatar, signUrls, mediaUrl, uploadFile, searchUsers, userRow } from './core.js';
import { setPinDialog } from './dm.js';
import { openStories } from './feed.js';
import { openCreateMenu, manageCloseFriends, startCreate } from './create.js';
import { openAccountSheet, logoutCurrent } from './accounts.js';
import { refreshBadges, applyMe } from './app.js';

// ---------- grid ----------
function gridPaginate(grid, scope, userId, cleanups) {
  let cursor = null, done = false, loading = false;
  const sentinel = h('div', { class: 'sentinel' }, h('div', { class: 'spinner' }));
  grid.after(sentinel);
  async function more() {
    if (loading || done) return;
    loading = true;
    const { data, error } = await sb.rpc('feed_posts', { p_scope: scope, p_before: cursor, p_limit: 24, p_user: userId });
    loading = false;
    if (error) { done = true; sentinel.remove(); return fail(error); }
    if (stopped) return;
    if (!cursor && !data.length) grid.append(h('p', { class: 'muted center pad span-all' }, scope === 'user_reels' ? 'No reels yet' : scope === 'user_reposts' ? 'No reposts yet' : scope === 'explore' ? 'Nothing to explore yet' : 'No posts yet'));
    const get = await signUrls(data.map(p => p.media[0].path));
    data.forEach(p => {
      const m = p.media[0];
      const thumb = m.type === 'video'
        ? h('video', { muted: true, playsinline: true, preload: 'metadata', src: get(m.path) + '#t=0.1' })
        : h('img', { src: get(m.path), alt: '', loading: 'lazy' });
      grid.append(h('a', { href: '#/p/' + p.id, class: 'tile' }, thumb,
        p.kind === 'reel' || m.type === 'video' ? h('span', { class: 'tile-ic' }, icon('reels', 18))
          : p.media.length > 1 ? h('span', { class: 'tile-ic' }, icon('grid', 16)) : null));
    });
    if (data.length) cursor = data[data.length - 1].created_at;
    if (data.length < 24) { done = true; sentinel.remove(); }
  }
  const io = new IntersectionObserver(e => { if (e[0].isIntersecting) more(); }, { rootMargin: '500px' });
  io.observe(sentinel);
  let stopped = false;
  const stop = () => { stopped = true; io.disconnect(); sentinel.remove(); };
  cleanups.push(stop);
  more();
  return stop;
}

// ---------- profile ----------
function profileExtras(p) {
  const items = [];
  if (p.music_path) {
    const audio = new Audio();
    audio.preload = 'none';
    const btn = h('button', { class: 'music-chip', 'aria-label': 'Play profile song' });
    const draw = () => btn.replaceChildren(icon(audio.paused ? 'play' : 'pause', 14), icon('music', 14),
      h('span', { class: 'ellipsis' }, p.music_title + (p.music_artist ? ' · ' + p.music_artist : '')));
    btn.onclick = async () => {
      try {
        if (!audio.src) audio.src = await mediaUrl(p.music_path);
        audio.paused ? await audio.play() : audio.pause();
      } catch (e) { fail(e); }
      draw();
    };
    audio.onended = audio.onpause = audio.onplay = draw;
    window.addEventListener('hashchange', () => audio.pause(), { once: true });
    draw();
    items.push(btn);
  }
  const line = [];
  if (p.location) line.push(h('span', { class: 'extra' }, icon('pin', 14), p.location));
  if (p.website) {
    let label = p.website;
    try { const u = new URL(p.website); label = (u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/$/, '')).slice(0, 40); } catch {}
    line.push(h('a', { class: 'extra link-out', href: p.website, target: '_blank', rel: 'noopener noreferrer nofollow' }, icon('link', 14), label));
  }
  if (line.length) items.push(h('div', { class: 'extras-line' }, line));
  return items.length ? h('div', { class: 'profile-extras' }, items) : null;
}

export async function viewProfile(root, cleanups, username) {
  document.body.classList.add('profile-mode');
  cleanups.push(() => document.body.classList.remove('profile-mode'));
  const { data: p, error } = await sb.from('profiles').select('*').eq('username', username.toLowerCase()).maybeSingle();
  if (error) return fail(error);
  const isMe = p?.id === state.me.id;

  // Header: search on the left, settings (own) on the right
  root.append(h('header', { class: 'profile-bar' },
    isMe ? h('a', { href: '#/search', class: 'icon-btn', 'aria-label': 'Search people' }, icon('search', 24))
         : h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => history.length > 1 ? history.back() : go('#/') }, icon('back', 26)),
    h('span', { class: 'grow' }),
    p ? (isMe
      ? h('button', { class: 'profile-handle', 'aria-label': 'Switch account', onclick: openAccountSheet }, p.username, h('span', { class: 'brand-caret' }, icon('back', 14)))
      : h('span', { class: 'profile-handle plain' }, p.username)) : null,
    h('span', { class: 'grow' }),
    isMe ? h('a', { href: '#/settings', class: 'icon-btn', 'aria-label': 'Settings' }, icon('settings', 24))
         : h('a', { href: '#/search', class: 'icon-btn', 'aria-label': 'Search people' }, icon('search', 24))));

  if (!p) { root.append(h('p', { class: 'muted center pad' }, 'This account does not exist.')); return; }
  const { data: st, error: e2 } = await sb.rpc('profile_stats', { p_user: p.id });
  if (e2) return fail(e2);
  const s = st[0];
  const canView = isMe || !p.is_private || s.i_follow === 'accepted';

  const stat = (n, label, fn) => h('button', { class: 'stat', onclick: fn, disabled: !fn },
    h('strong', {}, n.toLocaleString()), h('span', { class: 'small muted' }, label));

  let actions;
  if (isMe) {
    actions = h('div', { class: 'profile-actions' },
      h('a', { class: 'btn ghost grow', href: '#/edit' }, 'Edit profile'),
      h('button', { class: 'btn ghost square', 'aria-label': 'Create', onclick: openCreateMenu }, icon('add', 22)));
  } else {
    const followBtn = h('button', { class: 'btn grow' });
    const f = s.i_follow;
    followBtn.className = 'btn grow ' + (f ? 'ghost' : 'primary');
    followBtn.textContent = f === 'accepted' ? 'Following' : f === 'pending' ? 'Requested' : s.follows_me === 'accepted' ? 'Follow back' : 'Follow';
    followBtn.onclick = async () => {
      if (s.i_follow) {
        if (s.i_follow === 'accepted' && !await confirmDialog(`Unfollow ${p.username}?`, 'Unfollow')) return;
        const { error: err } = await sb.from('follows').delete().eq('follower_id', state.me.id).eq('following_id', p.id);
        if (err) return fail(err);
      } else {
        const { error: err } = await sb.from('follows').insert({ follower_id: state.me.id, following_id: p.id });
        if (err) return fail(err);
      }
      go(location.hash);
    };
    const favBtn = h('button', { class: 'btn ghost square fav-btn', 'aria-label': 'Add to favorites', title: 'Favorites' }, icon('star', 20));
    let isFav = false;
    const drawFav = () => { favBtn.classList.toggle('on', isFav); favBtn.setAttribute('aria-label', isFav ? 'Remove from favorites' : 'Add to favorites'); };
    sb.from('favorites').select('user_id').eq('owner_id', state.me.id).eq('user_id', p.id).maybeSingle().then(({ data }) => { isFav = !!data; drawFav(); });
    favBtn.onclick = async () => {
      const was = isFav; isFav = !was; drawFav();
      const { error: err } = was ? await sb.from('favorites').delete().eq('owner_id', state.me.id).eq('user_id', p.id)
                                 : await sb.from('favorites').insert({ user_id: p.id });
      if (err) { isFav = was; drawFav(); return fail(err); }
      toast(isFav ? 'Added to favorites' : 'Removed from favorites');
    };
    actions = h('div', { class: 'profile-actions' }, followBtn,
      h('button', { class: 'btn ghost grow', onclick: async () => {
        const { data, error: err } = await sb.rpc('start_direct', { p_other: p.id });
        if (err) return fail(err);
        go('#/c/' + data);
      } }, 'Message'), favBtn);
  }

  const highlightsRow = h('div', { class: 'highlights' });
  root.append(h('section', { class: 'profile' },
    avatar(p.avatar_path, 96),
    h('h1', { class: 'display-name' }, p.full_name || p.username),
    h('div', { class: 'handle muted' }, '@' + p.username, p.is_private ? icon('lock', 14) : null),
    h('div', { class: 'stats' },
      stat(s.posts, s.posts === 1 ? 'Post' : 'Posts'),
      stat(s.followers, s.followers === 1 ? 'Follower' : 'Followers', canView ? () => followList(p, 'followers') : null),
      stat(s.following, 'Following', canView ? () => followList(p, 'following') : null)),
    p.bio ? h('p', { class: 'bio' }, p.bio) : null,
    profileExtras(p),
    !isMe && s.follows_me === 'accepted' ? h('p', { class: 'muted small' }, 'Follows you') : null,
    actions),
    canView ? highlightsRow : null);

  if (!canView) {
    root.append(h('div', { class: 'private-gate' }, icon('lock', 40), h('strong', {}, 'This account is private'),
      h('p', { class: 'muted' }, 'Follow this account to see their posts, reels, stories and highlights.')));
    return;
  }

  async function loadHighlights() {
    const { data, error: err } = await sb.rpc('profile_highlights', { p_user: p.id });
    if (err) return fail(err);
    await signUrls(data.map(x => x.cover_path));
    const items = data.map(hl => {
      const cover = hl.cover_type === 'video'
        ? h('video', { muted: true, playsinline: true, preload: 'metadata' })
        : h('img', { alt: '' });
      signUrls([hl.cover_path]).then(get => { cover.src = get(hl.cover_path) + (hl.cover_type === 'video' ? '#t=0.1' : ''); });
      const el = h('button', { class: 'hl-item' }, h('div', { class: 'hl-cover' }, cover), h('span', { class: 'small ellipsis' }, hl.title));
      el.onclick = () => openStories([{ author_id: p.id, username: p.username, avatar_path: p.avatar_path,
        highlight: { id: hl.id, title: hl.title, owner_id: p.id }, onEdit: () => highlightEditor(hl) }], 0, loadHighlights);
      return el;
    });
    if (isMe) items.push(h('button', { class: 'hl-item', onclick: () => highlightEditor(null) },
      h('div', { class: 'hl-cover add' }, icon('add', 26)), h('span', { class: 'small' }, 'New')));
    highlightsRow.replaceChildren(...items);
    highlightsRow.hidden = !items.length;
  }
  loadHighlights();


  async function highlightEditor(existing) {
    const title = h('input', { class: 'input', maxlength: 30, placeholder: 'Highlight name' });
    title.value = existing?.title || '';
    const grid = h('div', { class: 'hl-pick' }, h('div', { class: 'spinner' }));
    const save = h('button', { class: 'btn primary block' }, existing ? 'Save changes' : 'Create highlight');
    const m = modal(existing ? 'Edit highlight' : 'New highlight', [
      title, h('p', { class: 'muted small' }, 'Choose stories to keep on your profile. Stories older than 24 hours can be added too.'), grid, save]);
    const [{ data: stories, error: err }, cur] = await Promise.all([
      sb.from('stories').select('id,media_path,media_type,created_at').eq('author_id', state.me.id).order('created_at', { ascending: false }).limit(300),
      existing ? sb.from('highlight_items').select('story_id,position').eq('highlight_id', existing.id) : Promise.resolve({ data: [] }),
    ]);
    if (err) return fail(err);
    const selected = new Set((cur.data || []).sort((a, b) => a.position - b.position).map(r => r.story_id));
    if (!stories.length) {
      grid.className = 'col gap';
      grid.replaceChildren(h('p', { class: 'muted center' }, 'You have no stories yet. Add a story first, then save it to a highlight.'),
        h('button', { class: 'btn ghost block', onclick: () => { m.close(); startCreate('story'); } }, 'Add a story'));
      save.disabled = true;
      return;
    }
    const get = await signUrls(stories.map(x => x.media_path));
    grid.replaceChildren(...stories.map(x => {
      const media = x.media_type === 'video' ? h('video', { muted: true, playsinline: true, preload: 'metadata', src: get(x.media_path) + '#t=0.1' })
        : h('img', { src: get(x.media_path), alt: '', loading: 'lazy' });
      const cell = h('button', { class: 'hl-pick-item' + (selected.has(x.id) ? ' on' : '') }, media,
        h('span', { class: 'hl-check' }, icon('check', 14)),
        h('span', { class: 'hl-date small' }, new Date(x.created_at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })));
      cell.onclick = () => { selected.has(x.id) ? selected.delete(x.id) : selected.add(x.id); cell.classList.toggle('on'); };
      return cell;
    }));
    save.onclick = async () => {
      const name = title.value.trim();
      if (!name) return toast('Give the highlight a name', 'error');
      if (!selected.size) return toast('Choose at least one story', 'error');
      busy(save, true, 'Saving...');
      try {
        const order = stories.filter(x => selected.has(x.id)).reverse().map(x => x.id); // oldest first
        let id = existing?.id;
        if (id) {
          const { error: e1 } = await sb.from('highlights').update({ title: name, cover_story_id: order[0] }).eq('id', id);
          if (e1) throw e1;
          const { error: e3 } = await sb.from('highlight_items').delete().eq('highlight_id', id);
          if (e3) throw e3;
        } else {
          const { data, error: e1 } = await sb.from('highlights').insert({ title: name, cover_story_id: order[0] }).select('id').single();
          if (e1) throw e1;
          id = data.id;
        }
        const { error: e4 } = await sb.from('highlight_items').insert(order.map((sid, i) => ({ highlight_id: id, story_id: sid, position: i })));
        if (e4) throw e4;
        m.close(); toast(existing ? 'Highlight updated' : 'Highlight created'); loadHighlights();
      } catch (e) { busy(save, false); fail(e); }
    };
  }

  const tabBody = h('div', { class: 'profile-tab-body' });
  const tabsDef = [['user', 'grid', 'Posts'], ['user_reels', 'reels', 'Reels'], ['pins', 'image', 'Pins'], ['music', 'music', 'Music'], ['user_reposts', 'repost', 'Reposts']];
  let stopGrid = null, tab = 'user';
  const tabs = h('div', { class: 'profile-tabs', role: 'tablist' });
  const drawTabs = () => tabs.replaceChildren(...tabsDef.map(([k, ic, label]) =>
    h('button', { class: 'profile-tab' + (tab === k ? ' on' : ''), role: 'tab', 'aria-selected': String(tab === k), 'aria-label': label, title: label, onclick: () => showTab(k) }, icon(ic, 22))));
  function showTab(k) {
    tab = k; drawTabs();
    stopGrid?.(); stopGrid = null;
    if (k === 'pins') { const v = userPins(p.id, cleanups); stopGrid = v.stop; tabBody.replaceChildren(v.el); return; }
    if (k === 'music') { tabBody.replaceChildren(userMusic(p.id)); return; }
    const grid = h('div', { class: 'grid rect' });
    tabBody.replaceChildren(grid);
    stopGrid = gridPaginate(grid, k, p.id, cleanups);
  }
  root.append(tabs, tabBody);
  showTab('user');
}

async function followList(p, which) {
  const list = h('div', { class: 'list' }, h('div', { class: 'spinner' }));
  const m = modal(which === 'followers' ? 'Followers' : 'Following', list);
  const isMe = p.id === state.me.id;
  const col = which === 'followers' ? 'follower_id' : 'following_id';
  const fk = which === 'followers' ? 'follows_follower_id_fkey' : 'follows_following_id_fkey';
  const { data, error } = await sb.from('follows').select(`${col}, profiles!${fk}(id,username,full_name,avatar_path)`)
    .eq(which === 'followers' ? 'following_id' : 'follower_id', p.id).eq('status', 'accepted').order('created_at', { ascending: false }).limit(500);
  if (error) return fail(error);
  await signUrls(data.map(r => r.profiles.avatar_path));
  list.replaceChildren(...(data.length ? data.map(r => {
    const u = r.profiles;
    const btn = isMe ? h('button', { class: 'btn ghost small', onclick: async (e) => {
      e.preventDefault(); e.stopPropagation();
      const q = which === 'followers'
        ? sb.from('follows').delete().eq('follower_id', u.id).eq('following_id', state.me.id)
        : sb.from('follows').delete().eq('follower_id', state.me.id).eq('following_id', u.id);
      const { error: err } = await q;
      if (err) return fail(err);
      e.target.closest('a').remove();
    } }, which === 'followers' ? 'Remove' : 'Unfollow') : null;
    return h('a', { href: '#/u/' + u.username, onclick: () => m.close() }, userRow(u, btn));
  }) : [h('p', { class: 'muted center' }, 'No one yet')]));
}

// ---------- edit profile ----------
export function normalizeLink(v) {
  v = v.trim();
  if (!v) return null;
  if (!/^https?:\/\//i.test(v)) v = 'https://' + v;
  try {
    const u = new URL(v);
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname.includes('.')) return undefined;
    return u.href.length <= 200 ? u.href : undefined;
  } catch { return undefined; }
}

export async function viewEdit(root) {
  const me = state.me;
  let newAvatar = null, newMusic = null, removeMusic = false;
  const av = avatar(me.avatar_path, 90);
  const pick = h('input', { type: 'file', accept: 'image/*', class: 'hidden' });
  pick.onchange = () => {
    newAvatar = pick.files[0]; if (!newAvatar) return;
    av.querySelector('img').src = URL.createObjectURL(newAvatar); av.classList.remove('empty');
  };
  const name = h('input', { class: 'input', maxlength: 60, value: me.full_name });
  const user = h('input', { class: 'input', maxlength: 30, value: me.username, autocapitalize: 'off' });
  const userHint = h('span', { class: 'small muted' });
  const bio = h('textarea', { class: 'input', maxlength: 300, rows: 4 }); bio.value = me.bio;

  // Gender (private)
  const { data: priv } = await sb.from('user_private').select('gender').eq('user_id', me.id).maybeSingle();
  let gender = priv?.gender || null;
  const genderSeg = h('div', { class: 'seg-choice' });
  const drawGender = () => genderSeg.replaceChildren(...[['female', 'Female'], ['male', 'Male']].map(([v, label]) =>
    h('button', { type: 'button', class: gender === v ? 'on' : '', 'aria-pressed': String(gender === v),
      onclick: () => { gender = gender === v ? null : v; drawGender(); } }, label)));
  drawGender();

  const location = h('input', { class: 'input', maxlength: 60, placeholder: 'City, country', value: me.location || '' });
  const website = h('input', { class: 'input', maxlength: 200, type: 'url', inputmode: 'url', autocapitalize: 'off', placeholder: 'yourwebsite.com', value: me.website || '' });

  // Profile music
  const musicBox = h('div', { class: 'col gap-s' });
  const musicPick = h('input', { type: 'file', accept: 'audio/*', class: 'hidden' });
  const mTitle = h('input', { class: 'input', maxlength: 80, placeholder: 'Song title', value: me.music_title || '' });
  const mArtist = h('input', { class: 'input', maxlength: 80, placeholder: 'Artist (optional)', value: me.music_artist || '' });
  musicPick.onchange = () => {
    const f = musicPick.files[0]; if (!f) return;
    newMusic = f; removeMusic = false;
    if (!mTitle.value) mTitle.value = f.name.replace(/\.[^.]+$/, '').slice(0, 80);
    drawMusic();
  };
  function drawMusic() {
    const has = newMusic || (me.music_path && !removeMusic);
    musicBox.replaceChildren(...[
      has ? h('div', { class: 'music-row' }, icon('music', 18),
        h('span', { class: 'grow ellipsis small' }, newMusic ? newMusic.name : 'Current song'),
        h('button', { type: 'button', class: 'link-btn small', onclick: () => musicPick.click() }, 'Change'),
        h('button', { type: 'button', class: 'link-btn small danger-text', onclick: () => { newMusic = null; removeMusic = true; drawMusic(); } }, 'Remove'))
        : h('button', { type: 'button', class: 'btn ghost', onclick: () => musicPick.click() }, icon('music', 18), ' Choose an audio file'),
      has ? mTitle : null, has ? mArtist : null, musicPick].filter(Boolean));
  }
  drawMusic();

  const save = h('button', { class: 'btn primary block' }, 'Save');
  user.oninput = debounce(async () => {
    const v = user.value.trim().toLowerCase();
    if (v === me.username) return userHint.textContent = '';
    const { data } = await sb.rpc('username_available', { p_username: v });
    userHint.textContent = data ? 'Available' : 'Not available (3-30 characters: a-z, 0-9, dot, underscore)';
    userHint.className = 'small ' + (data ? 'ok-text' : 'danger-text');
  }, 350);

  save.onclick = async () => {
    const link = normalizeLink(website.value);
    if (link === undefined) return toast('The link is not a valid web address', 'error');
    const hasMusic = newMusic || (me.music_path && !removeMusic);
    if (hasMusic && !mTitle.value.trim()) return toast('Add a song title', 'error');
    const uploaded = [];
    try {
      busy(save, true, 'Saving...');
      const patch = { full_name: name.value.trim(), username: user.value.trim().toLowerCase(), bio: bio.value.trim(),
        location: location.value.trim() || null, website: link };
      if (newAvatar) { patch.avatar_path = await uploadFile(newAvatar); uploaded.push(patch.avatar_path); }
      if (newMusic) {
        busy(save, true, 'Uploading song...');
        patch.music_path = await uploadFile(newMusic); uploaded.push(patch.music_path);
      }
      if (removeMusic) Object.assign(patch, { music_path: null, music_title: null, music_artist: null });
      else if (hasMusic) Object.assign(patch, { music_title: mTitle.value.trim(), music_artist: mArtist.value.trim() || null });
      const { data, error } = await sb.from('profiles').update(patch).eq('id', me.id).select().single();
      if (error) {
        if (error.code === '23505') throw new Error('That username is taken');
        if (error.code === '23514' && /username/.test(error.message)) throw new Error('Username: 3-30 characters, a-z, 0-9, dot or underscore');
        throw error;
      }
      const { error: e2 } = await sb.from('user_private').update({ gender }).eq('user_id', me.id);
      if (e2) throw e2;
      const old = [];
      if (newAvatar && me.avatar_path) old.push(me.avatar_path);
      if ((newMusic || removeMusic) && me.music_path) old.push(me.music_path);
      if (old.length) sb.storage.from('media').remove(old);
      applyMe(data); toast('Profile saved'); go('#/u/' + data.username);
    } catch (e) {
      if (uploaded.length) sb.storage.from('media').remove(uploaded);
      busy(save, false); fail(e);
    }
  };

  root.append(h('div', { class: 'pad col gap' },
    h('div', { class: 'col center gap-s' }, av, h('button', { class: 'link-btn strong', onclick: () => pick.click() }, 'Change photo'), pick,
      me.avatar_path ? h('button', { class: 'link-btn danger-text small', onclick: async () => {
        const { data, error } = await sb.from('profiles').update({ avatar_path: null }).eq('id', me.id).select().single();
        if (error) return fail(error);
        sb.storage.from('media').remove([me.avatar_path]); applyMe(data); go('#/edit');
      } }, 'Remove photo') : null),
    h('label', { class: 'field' }, h('span', {}, 'Name'), name),
    h('label', { class: 'field' }, h('span', {}, 'Username'), user, userHint),
    h('label', { class: 'field' }, h('span', {}, 'Bio'), bio),
    h('div', { class: 'field' }, h('span', {}, 'Gender'), genderSeg,
      h('span', { class: 'small muted' }, 'Private. Not shown on your profile.')),
    h('label', { class: 'field' }, h('span', {}, 'Location'), location),
    h('label', { class: 'field' }, h('span', {}, 'Link'), website),
    h('div', { class: 'field' }, h('span', {}, 'Profile music'), musicBox),
    save));
}

// ---------- search / explore ----------
export async function viewSearch(root, cleanups) {
  const q = h('input', { type: 'search', class: 'input', placeholder: 'Search people' });
  const res = h('div', { class: 'list' });
  const grid = h('div', { class: 'grid' });
  root.append(h('div', { class: 'pad-x pad-top' }, q, res), h('h3', { class: 'section-title' }, 'Explore'), grid);
  setTimeout(() => q.focus(), 50);
  q.oninput = debounce(async () => {
    try {
      const users = await searchUsers(q.value);
      await signUrls(users.map(u => u.avatar_path));
      res.replaceChildren(...(q.value.trim() && !users.length ? [h('p', { class: 'muted center' }, 'No accounts found')] :
        users.map(u => h('a', { href: '#/u/' + u.username }, userRow(u)))));
    } catch (e) { fail(e); }
  });
  gridPaginate(grid, 'explore', null, cleanups);
}

// ---------- notifications + follow requests ----------
export async function viewNotifications(root) {
  const reqBox = h('div');
  const list = h('div', { class: 'list pad-x' }, h('div', { class: 'spinner' }));
  root.append(h('h2', { class: 'pad-x pad-top' }, 'Notifications'), reqBox, list);

  const { data: reqs, error: e1 } = await sb.from('follows').select('follower_id,created_at,profiles!follows_follower_id_fkey(id,username,full_name,avatar_path)')
    .eq('following_id', state.me.id).eq('status', 'pending').order('created_at', { ascending: false });
  if (e1) return fail(e1);
  await signUrls(reqs.map(r => r.profiles.avatar_path));
  if (reqs.length) reqBox.append(h('h3', { class: 'section-title' }, `Follow requests (${reqs.length})`),
    h('div', { class: 'list pad-x' }, reqs.map(r => {
      const row = userRow(r.profiles, h('div', { class: 'row gap-s' },
        h('button', { class: 'btn primary small', onclick: async () => {
          const { error } = await sb.from('follows').update({ status: 'accepted' }).eq('follower_id', r.follower_id).eq('following_id', state.me.id);
          if (error) return fail(error);
          row.replaceWith(userRow(r.profiles, h('span', { class: 'muted small' }, 'Accepted')));
        } }, 'Confirm'),
        h('button', { class: 'btn ghost small', onclick: async () => {
          const { error } = await sb.from('follows').delete().eq('follower_id', r.follower_id).eq('following_id', state.me.id);
          if (error) return fail(error);
          row.remove();
        } }, 'Delete')));
      return row;
    })));

  const { data, error } = await sb.from('notifications')
    .select('id,type,body,post_id,is_read,created_at,actor:profiles!notifications_actor_id_fkey(username,avatar_path)')
    .eq('user_id', state.me.id).neq('type', 'follow_request').order('created_at', { ascending: false }).limit(100);
  if (error) return fail(error);
  await signUrls(data.map(n => n.actor.avatar_path));
  const text = { like: 'liked your post.', comment: 'commented: ', follow: 'started following you.', follow_accept: 'accepted your follow request.', note_reaction: 'reacted to your note: ', repost: 'reposted your reel.' };
  list.replaceChildren(...(data.length ? data.map(n => h('a', { href: n.post_id ? '#/p/' + n.post_id : n.type === 'note_reaction' ? '#/inbox' : '#/u/' + n.actor.username, class: 'notif' + (n.is_read ? '' : ' unread') },
    avatar(n.actor.avatar_path, 44),
    h('p', { class: 'grow' }, h('strong', {}, n.actor.username), ' ', text[n.type], n.type === 'comment' || n.type === 'note_reaction' ? n.body : '', ' ',
      h('span', { class: 'muted small' }, timeAgo(n.created_at)))))
    : [h('p', { class: 'muted center pad' }, 'No notifications yet')]));
  if (data.some(n => !n.is_read)) {
    await sb.from('notifications').update({ is_read: true }).eq('user_id', state.me.id).eq('is_read', false);
    refreshBadges();
  }
}

// ---------- settings ----------
export async function viewSettings(root) {
  const me = state.me;
  const [{ data: { user } }, { data: priv }] = await Promise.all([
    sb.auth.getUser(), sb.from('user_private').select('gender').eq('user_id', me.id).maybeSingle()]);
  const isFemale = priv?.gender === 'female';   // the period tracker is only offered to female accounts
  const toggle = (label, desc, key) => {
    const input = h('input', { type: 'checkbox', class: 'switch' }); input.checked = !!me[key];
    input.onchange = async () => {
      const { data, error } = await sb.from('profiles').update({ [key]: input.checked }).eq('id', me.id).select().single();
      if (error) { input.checked = !input.checked; return fail(error); }
      applyMe(data);
      if (key === 'is_private' && !input.checked) toast('Your account is public. Pending requests were accepted.');
    };
    return h('label', { class: 'setting' }, h('div', { class: 'grow' }, h('div', {}, label), desc ? h('div', { class: 'muted small' }, desc) : null), input);
  };
  const select = (label, key, options) => {
    const sel = h('select', { class: 'input' }, options.map(([v, t]) => h('option', { value: v, selected: me[key] === v }, t)));
    sel.onchange = async () => {
      const { data, error } = await sb.from('profiles').update({ [key]: sel.value }).eq('id', me.id).select().single();
      if (error) return fail(error);
      applyMe(data); drawPreview();
    };
    return h('label', { class: 'setting' }, h('div', { class: 'grow' }, label), sel);
  };
  const preview = h('div');
  function drawPreview() {
    preview.replaceChildren(h('div', { class: `chat preview-chat font-${state.me.dm_font} theme-${state.me.dm_theme}` },
      h('div', { class: 'msgs' },
        h('div', { class: 'msg theirs' }, h('div', { class: 'bubble' }, 'Are we still on for tonight?')),
        h('div', { class: 'msg mine' }, h('div', { class: 'bubble' }, 'Yes, see you at eight.')))));
  }
  drawPreview();
  // Phone notifications for this device
  function pushToggle() {
    const sw = h('input', { type: 'checkbox', class: 'switch', disabled: !push.supported() });
    const note = h('div', { class: 'muted small' }, push.supported() ? 'Messages, calls, likes and follows, even when Lumen is closed. Locked chats only say "New message".' : 'This browser cannot show notifications.');
    push.enabled().then(on => { sw.checked = on; }).catch(() => {});
    sw.onchange = async () => {
      sw.disabled = true;
      try {
        if (sw.checked) { await push.enable(); toast('Notifications are on for this device'); }
        else { await push.disable(); toast('Notifications are off for this device'); }
      } catch (e) { sw.checked = false; toast(e.message, 'error'); }
      sw.disabled = false;
    };
    return h('label', { class: 'setting' }, h('div', { class: 'grow' }, h('div', {}, 'Phone notifications'), note), sw);
  }
  const link = (label, fn, danger) => h('button', { class: 'setting link' + (danger ? ' danger-text' : ''), onclick: fn }, h('span', { class: 'grow' }, label), icon('back', 18, 'flip'));

  let permState = 'Notification' in window ? Notification.permission : 'unsupported';
  const permBtn = h('button', { class: 'btn ghost small', disabled: permState !== 'default', onclick: async () => {
    permState = await Notification.requestPermission();
    permBtn.textContent = permState === 'granted' ? 'Allowed' : 'Blocked'; permBtn.disabled = true;
  } }, permState === 'granted' ? 'Allowed' : permState === 'denied' ? 'Blocked in browser' : permState === 'unsupported' ? 'Not supported' : 'Allow');

  root.append(h('div', { class: 'settings' },
    h('h2', { class: 'pad-x pad-top' }, 'Settings'),
    h('h3', { class: 'section-title' }, 'Account'),
    h('div', { class: 'group' },
      h('div', { class: 'setting' }, h('div', { class: 'grow' }, h('div', {}, 'Email'), h('div', { class: 'muted small' }, user?.email || ''))),
      link('Edit profile', () => go('#/edit')),
      link('Change password', changePassword),
      link('Switch account', () => openAccountSheet()),
      link('Log out of @' + me.username, () => logoutCurrent(), true)),
    h('h3', { class: 'section-title' }, 'Privacy'),
    h('div', { class: 'group' },
      toggle('Private account', 'Only approved followers see your posts, reels, stories and notes.', 'is_private'),
      toggle('Ghost mode', 'Watch stories without appearing in viewer lists, and read messages without sending "Seen".', 'ghost_mode'),
      pushToggle(),
      link('Saved', () => go('#/saved')),
      link('Close friends', () => manageCloseFriends()),
      link('Locked chats PIN', () => setPinDialog(false)),
      h('p', { class: 'muted small pad-x' }, 'To open locked chats, tap the app name at the top.')),
    h('h3', { class: 'section-title' }, 'Notifications'),
    h('div', { class: 'group' },
      toggle('Likes', null, 'notif_likes'), toggle('Comments', null, 'notif_comments'),
      toggle('New followers', null, 'notif_follows'), toggle('Messages', 'Show an alert for new messages while the app is open in the background.', 'notif_messages'),
      h('div', { class: 'setting' }, h('div', { class: 'grow' }, 'Device alerts'), permBtn)),
    h('h3', { class: 'section-title' }, 'Chats'),
    h('div', { class: 'group' },
      select('Message font', 'dm_font', [['system', 'Default'], ['serif', 'Serif'], ['mono', 'Monospace'], ['rounded', 'Rounded']]),
      select('Chat theme', 'dm_theme', [['default', 'Default'], ['midnight', 'Midnight'], ['forest', 'Forest'], ['sand', 'Sand'], ['rose', 'Rose']]),
      preview),
    h('h3', { class: 'section-title' }, 'Health'),
    h('div', { class: 'group' },
      isFemale ? link('Period tracker', () => go('#/period')) : null,
      link('Water', () => go('#/water')),
      link('Workouts', () => go('#/workouts')))));
}

function changePassword() {
  const p1 = h('input', { class: 'input', type: 'password', minlength: 8, placeholder: 'New password (min 8 characters)', autocomplete: 'new-password' });
  const p2 = h('input', { class: 'input', type: 'password', placeholder: 'Repeat new password', autocomplete: 'new-password' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Update password');
  const form = h('form', { class: 'col gap' }, p1, p2, btn);
  const m = modal('Change password', form);
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (p1.value.length < 8) return toast('Password must be at least 8 characters', 'error');
    if (p1.value !== p2.value) return toast('Passwords do not match', 'error');
    busy(btn, true);
    const { error } = await sb.auth.updateUser({ password: p1.value });
    busy(btn, false);
    if (error) return fail(error);
    m.close(); toast('Password updated');
  };
}

// ---------- period tracker ----------
const DAY = 86400000;
const toDate = (s) => { const [y, m, d] = s.split('-').map(Number); return new Date(y, m - 1, d); };
const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const addDays = (d, n) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const diffDays = (a, b) => Math.round((a - b) / DAY);

export async function viewPeriod(root) {
  const { data: priv } = await sb.from('user_private').select('gender').eq('user_id', state.me.id).maybeSingle();
  if (priv?.gender !== 'female') {
    root.append(h('div', { class: 'pad col gap center' }, h('h2', {}, 'Period tracker'),
      h('p', { class: 'muted' }, 'The period tracker is available for accounts set to Female in Edit profile.'),
      h('button', { class: 'btn ghost', onclick: () => go('#/settings') }, 'Back to settings')));
    return;
  }
  let entries = [], prefs = { cycle_length: 28, period_length: 5 };
  let month = new Date(); month.setDate(1);
  const summary = h('div', { class: 'card' });
  const cal = h('div', { class: 'card' });
  const listEl = h('div', { class: 'list' });
  root.append(h('div', { class: 'pad col gap' },
    h('h2', {}, 'Period tracker'),
    h('p', { class: 'muted small' }, 'Private to you. Predictions are estimates based on your logged cycles.'),
    summary, cal, logForm(), h('h3', {}, 'History'), listEl, settingsCard()));

  async function load() {
    const [{ data, error }, { data: pr }] = await Promise.all([
      sb.from('period_entries').select('*').order('start_date', { ascending: false }).limit(48),
      sb.from('user_private').select('cycle_length,period_length').eq('user_id', state.me.id).maybeSingle(),
    ]);
    if (error) return fail(error);
    entries = data; if (pr) prefs = pr;
    draw();
  }
  function stats() {
    const starts = entries.map(e => toDate(e.start_date)).sort((a, b) => a - b);
    const gaps = [];
    for (let i = 1; i < starts.length; i++) { const g = diffDays(starts[i], starts[i - 1]); if (g >= 20 && g <= 45) gaps.push(g); }
    const recent = gaps.slice(-6);
    const cycle = recent.length ? Math.round(recent.reduce((a, b) => a + b, 0) / recent.length) : prefs.cycle_length;
    const lens = entries.filter(e => e.end_date).map(e => diffDays(toDate(e.end_date), toDate(e.start_date)) + 1).slice(0, 6);
    const plen = lens.length ? Math.round(lens.reduce((a, b) => a + b, 0) / lens.length) : prefs.period_length;
    const last = starts[starts.length - 1] || null;
    const predicted = [];
    if (last) { let n = addDays(last, cycle); const today = new Date(); today.setHours(0, 0, 0, 0);
      while (n < today) n = addDays(n, cycle);
      for (let i = 0; i < 3; i++) predicted.push(addDays(n, i * cycle)); }
    return { cycle, plen, last, predicted, basedOn: recent.length };
  }
  function dayClasses(d, st) {
    const t = d.getTime(), cls = [];
    for (const e of entries) {
      const s = toDate(e.start_date).getTime();
      const end = e.end_date ? toDate(e.end_date).getTime() : (diffDays(new Date(), toDate(e.start_date)) < 10 ? Math.min(Date.now(), s + (st.plen - 1) * DAY) : s + (st.plen - 1) * DAY);
      if (t >= s && t <= end) cls.push('period');
    }
    for (const p of st.predicted) {
      const s = p.getTime();
      if (t >= s && t < s + st.plen * DAY && !cls.includes('period')) cls.push('predicted');
      const ov = addDays(p, -14).getTime();
      if (t === ov) cls.push('ovulation');
      else if (t >= ov - 5 * DAY && t <= ov + DAY) cls.push('fertile');
    }
    if (iso(d) === iso(new Date())) cls.push('today');
    return cls.join(' ');
  }
  function draw() {
    const st = stats();
    const next = st.predicted[0];
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const ongoing = entries.find(e => !e.end_date && diffDays(today, toDate(e.start_date)) < 15);
    summary.replaceChildren(
      ongoing ? h('div', {}, h('div', { class: 'big' }, `Day ${diffDays(today, toDate(ongoing.start_date)) + 1}`), h('div', { class: 'muted' }, 'of your current period'))
        : next ? h('div', {}, h('div', { class: 'big' }, diffDays(next, today) === 0 ? 'Today' : `${diffDays(next, today)} days`),
            h('div', { class: 'muted' }, 'until your next period (' + next.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ')'))
        : h('div', { class: 'muted' }, 'Log your first period to see predictions.'),
      h('div', { class: 'row gap wrap small muted pad-top' },
        h('span', {}, `Average cycle: ${st.cycle} days`), h('span', {}, `Average period: ${st.plen} days`),
        h('span', {}, st.basedOn ? `Based on ${st.basedOn} cycle${st.basedOn > 1 ? 's' : ''}` : 'Using your default cycle length')));

    const first = new Date(month), startPad = (first.getDay() + 6) % 7;
    const daysIn = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
    const cells = [];
    for (let i = 0; i < startPad; i++) cells.push(h('span'));
    for (let d = 1; d <= daysIn; d++) {
      const date = new Date(month.getFullYear(), month.getMonth(), d);
      cells.push(h('button', { class: 'cal-day ' + dayClasses(date, st), onclick: () => dayAction(date) }, String(d)));
    }
    cal.replaceChildren(
      h('div', { class: 'row between' },
        h('button', { class: 'icon-btn', onclick: () => { month = new Date(month.getFullYear(), month.getMonth() - 1, 1); draw(); } }, icon('back', 20)),
        h('strong', {}, month.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })),
        h('button', { class: 'icon-btn', onclick: () => { month = new Date(month.getFullYear(), month.getMonth() + 1, 1); draw(); } }, icon('back', 20, 'flip'))),
      h('div', { class: 'cal' }, ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map(d => h('span', { class: 'cal-head' }, d)), cells),
      h('div', { class: 'legend small' },
        h('span', {}, h('i', { class: 'period' }), 'Period'), h('span', {}, h('i', { class: 'predicted' }), 'Predicted'),
        h('span', {}, h('i', { class: 'fertile' }), 'Fertile window'), h('span', {}, h('i', { class: 'ovulation' }), 'Ovulation (est.)')));

    listEl.replaceChildren(...(entries.length ? entries.map(e => {
      const len = e.end_date ? diffDays(toDate(e.end_date), toDate(e.start_date)) + 1 : null;
      return h('div', { class: 'user-row' }, icon('calendar', 20, 'muted'),
        h('div', { class: 'grow' },
          h('div', { class: 'strong' }, toDate(e.start_date).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }),
            e.end_date ? ' - ' + toDate(e.end_date).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : ' - ongoing'),
          h('div', { class: 'muted small' }, [len ? `${len} days` : null, e.flow ? e.flow + ' flow' : null, e.note].filter(Boolean).join(' · '))),
        !e.end_date ? h('button', { class: 'btn ghost small', onclick: async () => {
          const end = iso(new Date()) < e.start_date ? e.start_date : iso(new Date());
          const { error } = await sb.from('period_entries').update({ end_date: end }).eq('id', e.id);
          if (error) return fail(error); load();
        } }, 'End today') : null,
        h('button', { class: 'icon-btn small', 'aria-label': 'Delete entry', onclick: async () => {
          if (!await confirmDialog('Delete this entry?', 'Delete')) return;
          const { error } = await sb.from('period_entries').delete().eq('id', e.id);
          if (error) return fail(error); load();
        } }, icon('trash', 16)));
    }) : [h('p', { class: 'muted center' }, 'No entries yet')]));
  }
  function dayAction(date) {
    const d = iso(date);
    const inside = entries.find(e => d >= e.start_date && (!e.end_date || d <= e.end_date));
    const ongoing = entries.find(e => !e.end_date && d >= e.start_date);
    const acts = [];
    if (date > new Date()) return toast('You can only log past or current days');
    if (ongoing && !inside?.end_date) acts.push({ label: 'Period ended on ' + date.toLocaleDateString(), run: async () => {
      const { error } = await sb.from('period_entries').update({ end_date: d }).eq('id', ongoing.id); if (error) return fail(error); load(); } });
    if (!inside) acts.push({ label: 'Period started on ' + date.toLocaleDateString(), run: async () => {
      const { error } = await sb.from('period_entries').insert({ start_date: d }); if (error) return fail(error); load(); } });
    if (inside) acts.push({ label: 'Delete this period entry', danger: true, run: async () => {
      const { error } = await sb.from('period_entries').delete().eq('id', inside.id); if (error) return fail(error); load(); } });
    if (acts.length) sheet(acts);
  }
  function logForm() {
    const start = h('input', { class: 'input', type: 'date', required: true, max: iso(new Date()) });
    const end = h('input', { class: 'input', type: 'date', max: iso(new Date()) });
    const flow = h('select', { class: 'input' }, h('option', { value: '' }, 'Flow (optional)'), ['light', 'medium', 'heavy'].map(f => h('option', { value: f }, f)));
    const note = h('input', { class: 'input', maxlength: 300, placeholder: 'Note (optional)' });
    const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Log period');
    const form = h('form', { class: 'card col gap' }, h('strong', {}, 'Log a period'),
      h('div', { class: 'row gap-s' }, h('label', { class: 'field grow' }, h('span', {}, 'Start'), start), h('label', { class: 'field grow' }, h('span', {}, 'End (optional)'), end)),
      flow, note, btn);
    form.onsubmit = async (e) => {
      e.preventDefault();
      if (end.value && end.value < start.value) return toast('End date is before start date', 'error');
      busy(btn, true);
      const { error } = await sb.from('period_entries').insert({ start_date: start.value, end_date: end.value || null, flow: flow.value || null, note: note.value.trim() || null });
      busy(btn, false);
      if (error) return fail(error);
      form.reset(); toast('Logged'); load();
    };
    return form;
  }
  function settingsCard() {
    const cyc = h('input', { class: 'input', type: 'number', min: 20, max: 45 });
    const len = h('input', { class: 'input', type: 'number', min: 1, max: 10 });
    const btn = h('button', { class: 'btn ghost', type: 'submit' }, 'Save defaults');
    sb.from('user_private').select('cycle_length,period_length').eq('user_id', state.me.id).maybeSingle().then(({ data }) => {
      if (data) { cyc.value = data.cycle_length; len.value = data.period_length; }
    });
    const form = h('form', { class: 'card col gap' }, h('strong', {}, 'Defaults'),
      h('p', { class: 'muted small' }, 'Used until you have logged at least two cycles.'),
      h('div', { class: 'row gap-s' }, h('label', { class: 'field grow' }, h('span', {}, 'Cycle length (days)'), cyc), h('label', { class: 'field grow' }, h('span', {}, 'Period length (days)'), len)), btn);
    form.onsubmit = async (e) => {
      e.preventDefault();
      const { error } = await sb.from('user_private').update({ cycle_length: +cyc.value, period_length: +len.value }).eq('user_id', state.me.id);
      if (error) return fail(error);
      prefs = { cycle_length: +cyc.value, period_length: +len.value }; toast('Saved'); draw();
    };
    return form;
  }
  load();
}
