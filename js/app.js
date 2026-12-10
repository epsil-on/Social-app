// App shell: auth, routing, navigation, badges, realtime alerts.
import { sb, state, h, icon, go, toast, fail, modal, busy, debounce, avatar, APP_NAME } from './core.js';
import { isOffline, isNetworkError, onConnectionChange, setOfflineUser, forgetUser } from './offline.js';
import { viewFeed, viewPost, viewReels, viewSaved, openFeedMenu } from './feed.js';
import { viewNoteComposer } from './notes.js';
import { viewCreateMedia } from './create.js';
import { initCalls, stopCalls } from './calls.js';
import { viewCallLog } from './calllog.js';
import { player } from './player.js';
import { push } from './push.js';
import { viewPins, viewPin, viewBoard, viewNewPin } from './pins.js';
import { viewMusic, viewArtist, viewDownloads, viewSavedMusic, viewUploadMusic } from './music.js';
import { rememberCurrent } from './accounts.js';
import { viewCloset, viewClosetAll, viewStyleProfile, viewStylistChat } from './closet.js';
import { viewWater, viewWorkouts } from './health.js';

import { viewInbox, viewChat, unlockLocked } from './dm.js';
import { viewProfile, viewEdit, viewSearch, viewNotifications, viewSettings, viewPeriod } from './profile.js';

const appEl = document.getElementById('app');
let cleanups = [];
let globalChannel = null;
let renderToken = 0;

// ---------- auth screen ----------
function authScreen(mode = 'signin') {
  document.body.className = 'auth-mode';
  const email = h('input', { class: 'input', type: 'email', placeholder: 'Email', autocomplete: 'email', required: true });
  const pass = h('input', { class: 'input', type: 'password', placeholder: 'Password', autocomplete: mode === 'signin' ? 'current-password' : 'new-password', required: true, minlength: mode === 'signup' ? 8 : undefined });
  const fullName = h('input', { class: 'input', placeholder: 'Full name', maxlength: 60, autocomplete: 'name' });
  const username = h('input', { class: 'input', placeholder: 'Username', maxlength: 30, autocapitalize: 'off', autocomplete: 'username', required: true });
  const hint = h('span', { class: 'small muted' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, mode === 'signin' ? 'Log in' : 'Sign up');
  username.oninput = debounce(async () => {
    const v = username.value.trim().toLowerCase();
    if (!v) return hint.textContent = '';
    const { data } = await sb.rpc('username_available', { p_username: v });
    hint.textContent = data ? 'Available' : 'Not available. Use 3-30 characters: a-z, 0-9, dot, underscore.';
    hint.className = 'small ' + (data ? 'ok-text' : 'danger-text');
  }, 350);
  const form = h('form', { class: 'col gap' },
    mode === 'signup' ? [fullName, username, hint] : null, email, pass, btn);
  form.onsubmit = async (e) => {
    e.preventDefault();
    busy(btn, true);
    try {
      if (mode === 'signin') {
        const { error } = await sb.auth.signInWithPassword({ email: email.value.trim(), password: pass.value });
        if (error) throw error;
      } else {
        const u = username.value.trim().toLowerCase();
        const { data: ok } = await sb.rpc('username_available', { p_username: u });
        if (!ok) throw new Error('That username is not available');
        if (pass.value.length < 8) throw new Error('Password must be at least 8 characters');
        const { data, error } = await sb.auth.signUp({ email: email.value.trim(), password: pass.value,
          options: { data: { username: u, full_name: fullName.value.trim() }, emailRedirectTo: location.origin + location.pathname } });
        if (error) throw error;
        if (!data.session) {
          appEl.replaceChildren(h('div', { class: 'auth' }, h('h1', { class: 'brand' }, APP_NAME),
            h('div', { class: 'card col gap' }, h('strong', {}, 'Check your email'),
              h('p', { class: 'muted' }, `We sent a confirmation link to ${email.value.trim()}. Open it to activate your account, then log in.`),
              h('button', { class: 'btn ghost block', onclick: () => authScreen('signin') }, 'Back to log in'))));
          return;
        }
      }
    } catch (err) { fail(err); }
    busy(btn, false);
  };
  const forgot = h('button', { class: 'link-btn small', type: 'button', onclick: async () => {
    if (!email.value.trim()) return toast('Enter your email first', 'error');
    const { error } = await sb.auth.resetPasswordForEmail(email.value.trim(), { redirectTo: location.origin + location.pathname });
    if (error) return fail(error);
    toast('Password reset link sent');
  } }, 'Forgot password?');
  appEl.replaceChildren(h('div', { class: 'auth' },
    h('h1', { class: 'brand' }, APP_NAME),
    h('p', { class: 'muted center' }, mode === 'signin' ? 'Log in to see posts, reels and messages from your friends.' : 'Create an account to share with your friends.'),
    h('div', { class: 'card' }, form, mode === 'signin' ? h('div', { class: 'center pad-top' }, forgot) : null),
    h('div', { class: 'card center' }, mode === 'signin' ? 'New here? ' : 'Have an account? ',
      h('button', { class: 'link-btn strong', onclick: () => authScreen(mode === 'signin' ? 'signup' : 'signin') }, mode === 'signin' ? 'Sign up' : 'Log in'))));
}

// ---------- shell ----------
let shell = null;
function buildShell() {
  // Tapping the app name opens the locked chats (asks for the PIN)
  // In Messages the app name opens locked chats; everywhere else it opens the feed menu
  const inDMs = () => /^#\/(inbox|locked)/.test(location.hash);
  const brand = h('button', { class: 'brand-small', 'aria-label': APP_NAME, onclick: () => inDMs() ? unlockLocked() : openFeedMenu() },
    APP_NAME, h('span', { class: 'brand-caret' }, icon('back', 14)));
  const notifBadge = h('span', { class: 'dot-badge', hidden: true });
  const dmBadge = h('span', { class: 'dot-badge count', hidden: true });
  const navAv = h('span', { class: 'nav-av' });
  const top = h('header', { class: 'topbar' },
    h('a', { href: '#/feed', class: 'icon-btn top-feed', 'aria-label': 'Stories, posts and reels', title: 'Feed' }, icon('arrowLeft', 24)),
    h('span', { class: 'grow' }), brand,
    h('a', { href: '#/search', class: 'icon-btn top-search', 'aria-label': 'Search' }, icon('search', 24)),
    h('a', { href: '#/music/upload', class: 'icon-btn top-music', 'aria-label': 'Publish your music', title: 'Publish your music' }, icon('add', 25)),
    h('a', { href: '#/music/downloads', class: 'icon-btn top-music', 'aria-label': 'Downloads, play offline', title: 'Downloads' }, icon('download', 24)),
    h('a', { href: '#/music/saved', class: 'icon-btn top-music', 'aria-label': 'Saved songs, play online', title: 'Saved' }, icon('bookmark', 23)),
    h('a', { href: '#/notifications', class: 'icon-btn rel', 'aria-label': 'Notifications' }, icon('bell', 24), notifBadge),
    h('a', { href: '#/inbox', class: 'icon-btn top-dms', 'aria-label': 'Back to messages', title: 'Messages' }, icon('arrowRight', 24)));
  const nav = h('nav', { class: 'bottom-nav' },
    h('a', { href: '#/', 'data-r': 'home', 'aria-label': 'Home' }, icon('home', 26)),
    h('a', { href: '#/music', 'data-r': 'music', 'aria-label': 'Music' }, icon('headphones', 27)),
    h('a', { href: '#/closet', 'data-r': 'closet', 'aria-label': 'Closet' }, icon('hanger', 28)),
    h('a', { href: '#/inbox', 'data-r': 'inbox', class: 'rel', 'aria-label': 'Messages' }, icon('send', 25), dmBadge),
    h('a', { href: '#/u/' + state.me.username, 'data-r': 'me', 'aria-label': 'Profile' }, navAv));
  const main = h('main', { class: 'main' });
  appEl.replaceChildren(top, main, nav);
  shell = { main, nav, notifBadge, dmBadge, navAv };
  drawNavAvatar();
}
function drawNavAvatar() {
  if (!shell) return;
  // No photo: outlined profile icon matching the other tabs. Photo: round picture.
  shell.navAv.replaceChildren(state.me.avatar_path ? avatar(state.me.avatar_path, 28) : icon('user', 26));
  shell.navAv.classList.toggle('has-photo', !!state.me.avatar_path);
  shell.nav.lastChild.href = '#/u/' + state.me.username;
}

export function applyMe(row) { state.me = row; drawNavAvatar(); }

export const refreshBadges = debounce(async () => {
  if (!shell || !state.me) return;
  const [{ data: inbox }, { count }] = await Promise.all([
    sb.rpc('get_inbox'),
    sb.from('notifications').select('id', { count: 'exact', head: true }).eq('user_id', state.me.id).eq('is_read', false),
  ]);
  const dm = (inbox || []).filter(c => c.my_status === 'accepted' && !c.is_locked && !c.is_muted && c.unread_count > 0).length;
  const req = (inbox || []).some(c => c.my_status === 'request' && !c.is_locked);
  shell.dmBadge.hidden = !dm && !req;
  shell.dmBadge.textContent = dm ? String(dm) : '';
  shell.dmBadge.classList.toggle('count', !!dm);
  shell.notifBadge.hidden = !count;
  document.title = (dm ? `(${dm}) ` : '') + APP_NAME;
}, 300);

function startGlobalRealtime() {
  if (globalChannel) sb.removeChannel(globalChannel);
  globalChannel = sb.channel('global-' + state.me.id)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, async ({ new: m }) => {
      refreshBadges();
      if (m.sender_id === state.me.id || location.hash === '#/c/' + m.conversation_id && !document.hidden) return;
      if (!state.me.notif_messages || !('Notification' in window) || Notification.permission !== 'granted' || !document.hidden) return;
      const { data: mem } = await sb.from('conversation_members').select('is_locked,status,muted').eq('conversation_id', m.conversation_id).eq('user_id', state.me.id).maybeSingle();
      if (!mem || mem.is_locked || mem.muted || mem.status !== 'accepted') return;
      const { data: s } = await sb.from('profiles').select('username').eq('id', m.sender_id).maybeSingle();
      const n = new Notification(s?.username || APP_NAME, { body: m.body || (m.call_id ? 'Call' : 'Sent an attachment'), tag: m.conversation_id });
      n.onclick = () => { window.focus(); go('#/c/' + m.conversation_id); n.close(); };
    })
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'notifications', filter: 'user_id=eq.' + state.me.id }, () => refreshBadges())
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'conversation_members', filter: 'user_id=eq.' + state.me.id }, () => refreshBadges())
    .subscribe();
}

// ---------- router ----------
const routes = [
  [/^#?\/?$/, viewPins, 'home'],
  [/^#\/pin\/new$/, viewNewPin, 'home'],
  [/^#\/pin\/((?:ov|lu):[\w-]+)$/, viewPin, 'home'],
  [/^#\/board\/([\w-]+)$/, viewBoard, 'home'],
  [/^#\/feed$/, viewFeed, 'feed'],
  [/^#\/feed\/(favorites|close|friends)$/, viewFeed, 'feed'],
  [/^#\/reels$/, viewReels, 'inbox'],
  [/^#\/music$/, viewMusic, 'music'],
  [/^#\/music\/artist\/(\d+)$/, viewArtist, 'music'],
  [/^#\/music\/downloads$/, viewDownloads, 'music'],
  [/^#\/music\/saved$/, viewSavedMusic, 'music'],
  [/^#\/music\/upload$/, viewUploadMusic, 'music'],
  [/^#\/saved$/, viewSaved, 'me'],
  [/^#\/calls$/, viewCallLog, 'inbox'],
  [/^#\/create\/note$/, viewNoteComposer, 'inbox'],
  [/^#\/create(?:\/(post|story|reel))?$/, viewCreateMedia, 'create'],
  [/^#\/inbox$/, (r, c) => viewInbox(r, c, false), 'inbox'],
  [/^#\/locked$/, (r, c) => viewInbox(r, c, true), 'inbox'],
  [/^#\/c\/([0-9a-f-]{36})$/, viewChat, 'inbox'],
  [/^#\/u\/([a-z0-9._]{1,30})$/i, viewProfile, 'profile'],
  [/^#\/p\/([0-9a-f-]{36})$/, viewPost, 'home'],
  [/^#\/closet$/, viewCloset, 'closet'],
  [/^#\/closet\/all$/, viewClosetAll, 'closet'],
  [/^#\/closet\/profile$/, viewStyleProfile, 'closet'],
  [/^#\/closet\/stylist$/, viewStylistChat, 'closet'],
  [/^#\/search$/, viewSearch, 'search'],
  [/^#\/notifications$/, viewNotifications, 'notif'],
  [/^#\/settings$/, viewSettings, 'me'],
  [/^#\/edit$/, viewEdit, 'me'],
  [/^#\/period$/, viewPeriod, 'me'],
  [/^#\/water$/, viewWater, 'me'],
  [/^#\/workouts$/, viewWorkouts, 'me'],
];

async function render() {
  if (!state.me) return;
  const token = ++renderToken;
  cleanups.forEach(fn => { try { fn(); } catch {} });
  cleanups = [];
  document.querySelectorAll('.modal-wrap, .story-overlay').forEach(el => el.remove());
  const hash = location.hash || '#/';
  let match = null, view = null, key = '';
  for (const [re, fn, k] of routes) { match = hash.match(re); if (match) { view = fn; key = k; break; } }
  if (!view) { go('#/'); return; }
  if (hash.startsWith('#/u/') && match[1].toLowerCase() === state.me.username) key = 'me';
  shell.nav.querySelectorAll('[data-r]').forEach(a => a.classList.toggle('on', a.dataset.r === key));
  document.body.classList.toggle('in-dms', /^#\/(inbox|locked)/.test(hash));
  document.body.classList.toggle('no-brand', /^#\/(notifications|search|settings|music)/.test(hash));
  document.body.classList.toggle('no-search', /^#\/(music|closet)/.test(hash));
  document.body.classList.toggle('in-music', /^#\/music(\/|$)/.test(hash));
  document.body.classList.toggle('in-feed', /^#\/feed(\/|$)/.test(hash));
  document.body.classList.toggle('closet-main', /^#\/closet\/?$/.test(hash));
  const main = h('div', { class: 'view' });
  shell.main.replaceChildren(main);
  shell.main.scrollTop = 0;
  try {
    const local = [];
    await view(main, local, ...match.slice(1).filter(Boolean));
    if (token !== renderToken) { local.forEach(fn => { try { fn(); } catch {} }); return; }
    cleanups.push(...local);
  } catch (e) {
    if (token === renderToken && (isOffline() || isNetworkError(e))) main.replaceChildren(offlineCard());
    else fail(e);
  }
}

// Shown in place of a page that needs the internet and was never saved on this phone
function offlineCard() {
  return h('div', { class: 'offline-card' },
    h('div', { class: 'offline-ic' }, icon('wifiOff', 30)),
    h('strong', {}, 'You are offline'),
    h('p', { class: 'muted small' }, 'This page has not been saved on this phone yet. Your downloaded songs and the chats you already opened still work.'),
    h('div', { class: 'row gap center' },
      h('button', { class: 'btn primary small', onclick: () => go('#/inbox') }, 'Messages'),
      h('button', { class: 'btn ghost small', onclick: () => go('#/music/downloads') }, 'Downloads')));
}

// Thin bar at the top while there is no connection; the page refreshes when it comes back
const offlineBar = h('div', { class: 'offline-bar', role: 'status', hidden: true }, icon('wifiOff', 15), 'Offline. Showing what is saved on this phone.');
document.body.append(offlineBar);
const showConnection = (off) => { offlineBar.hidden = !off; document.body.classList.toggle('is-offline', off); };
showConnection(isOffline());
onConnectionChange((off) => {
  showConnection(off);
  if (!off && state.me) { render(); refreshBadges(); }
});
window.addEventListener('hashchange', render);

// ---------- boot ----------
async function loadMe(user) {
  const { data, error } = await sb.from('profiles').select('*').eq('id', user.id).maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('Your profile could not be found. Try signing up again.');
  return data;
}

// The account saved on this phone. Without internet an expired login cannot be renewed, so the
// sign-in library reports no session while the saved one is still there: the app then opens
// from the saved copy, and renews the login once the connection is back.
function savedUser() {
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (!/^sb-.+-auth-token$/.test(k)) continue;
      const v = JSON.parse(localStorage.getItem(k) || 'null');
      if (v?.user?.id && v.refresh_token) return v.user;
    }
  } catch { /* storage blocked */ }
  return null;
}

let booted = null;
async function onSession(session) {
  if (!session && savedUser()) session = { user: savedUser(), offline: true };
  if (!session) {
    if (booted) forgetUser(booted);   // signed out: remove this account's offline copy
    booted = null; state.me = null; state.lockUnlocked = false; shell = null;
    setOfflineUser(null);
    cleanups.forEach(fn => { try { fn(); } catch {} }); cleanups = [];
    if (globalChannel) { sb.removeChannel(globalChannel); globalChannel = null; }
    stopCalls();
    player.stop();
    authScreen();
    return;
  }
  if (booted === session.user.id) return;
  booted = session.user.id;
  setOfflineUser(session.user.id);
  try {
    state.me = await loadMe(session.user);
    rememberCurrent();
    document.body.className = '';
    buildShell();
    startGlobalRealtime();
    initCalls();
    push.sync();
    refreshBadges();
    render();
  } catch (e) {
    booted = null;
    if (isOffline() || isNetworkError(e) || session.offline) {
      // no internet and nothing saved yet: wait for the connection instead of signing out
      document.body.className = 'auth-mode';
      appEl.replaceChildren(h('div', { class: 'auth' }, h('h1', { class: 'brand' }, APP_NAME),
        h('div', { class: 'card col gap center' }, h('strong', {}, 'You are offline'),
          h('p', { class: 'muted small' }, 'Connect to the internet once so Lumen can load your account. After that it opens without internet too.'),
          h('button', { class: 'btn primary block', onclick: () => onSession(session) }, 'Try again'))));
      const retry = onConnectionChange((off) => { if (!off) { retry(); onSession(session); } });
      return;
    }
    fail(e); await sb.auth.signOut();
  }
}

sb.auth.onAuthStateChange((event, session) => {
  if (event === 'TOKEN_REFRESHED' && state.me) setTimeout(rememberCurrent, 0);
  if (event === 'PASSWORD_RECOVERY') {
    setTimeout(() => {
      const p = h('input', { class: 'input', type: 'password', minlength: 8, placeholder: 'New password (min 8 characters)' });
      const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Save new password');
      const form = h('form', { class: 'col gap' }, p, btn);
      const m = modal('Reset your password', form);
      form.onsubmit = async (e) => {
        e.preventDefault();
        if (p.value.length < 8) return toast('At least 8 characters', 'error');
        busy(btn, true);
        const { error } = await sb.auth.updateUser({ password: p.value });
        busy(btn, false);
        if (error) return fail(error);
        m.close(); toast('Password updated');
      };
    }, 300);
  }
  setTimeout(() => onSession(session), 0);
});

// Hide locked chats again when the app goes to the background
document.addEventListener('visibilitychange', () => {
  if (document.hidden && state.lockUnlocked) {
    state.lockUnlocked = false;
    state.relockPending = true;
  }
  if (!document.hidden) {
    // Re-render a locked view so it asks for the PIN again
    if (state.relockPending && (location.hash === '#/locked' || location.hash.startsWith('#/c/'))) render();
    state.relockPending = false;
    refreshBadges();
  }
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('message', (e) => { if (e.data?.go) location.hash = e.data.go; });
  window.addEventListener('load', () => navigator.serviceWorker.register('./sw.js').catch(() => {}));
}
