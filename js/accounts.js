// Several accounts on one device: saved sessions, switching, adding, logging out.
import { push } from './push.js';
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY, APP_NAME } from './config.js';
import { sb, state, h, icon, toast, fail, busy, avatar, signUrls, debounce } from './core.js';

const KEY = 'lumen.accounts';
const load = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } };
const store = (list) => { try { localStorage.setItem(KEY, JSON.stringify(list)); } catch {} };

// Keep the active account's details and latest tokens in the saved list
export async function rememberCurrent() {
  if (!state.me) return;
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return;
  const list = load().filter(a => a.id !== state.me.id);
  list.unshift({ id: state.me.id, username: state.me.username, full_name: state.me.full_name, avatar_path: state.me.avatar_path,
    access_token: session.access_token, refresh_token: session.refresh_token });
  store(list.slice(0, 8));
}
function forget(id) { store(load().filter(a => a.id !== id)); }

async function activate(acc) {
  await push.detach();   // this phone stops getting the previous account's notifications
  const { error } = await sb.auth.setSession({ access_token: acc.access_token, refresh_token: acc.refresh_token });
  if (error) {
    forget(acc.id);
    toast(`@${acc.username} was signed out. Log in again to add it back.`, 'error');
    return false;
  }
  location.hash = '#/u/' + acc.username;
  location.reload();
  return true;
}

export async function switchTo(id) {
  if (id === state.me?.id) return;
  await rememberCurrent();
  const acc = load().find(a => a.id === id);
  if (acc) await activate(acc);
}

// Log out of the active account only; move to another saved account if there is one
export async function logoutCurrent() {
  const id = state.me?.id;
  forget(id);
  await push.detach();
  await sb.auth.signOut({ scope: 'local' }).catch(() => {});
  const next = load()[0];
  if (next) { if (!(await activate(next))) location.reload(); }
}

// ---------- account sheet ----------
export async function openAccountSheet() {
  await rememberCurrent();
  const list = load();
  await signUrls(list.map(a => a.avatar_path));
  const close = () => wrap.remove();
  const row = (a) => h('button', { class: 'acc-row' + (a.id === state.me.id ? ' on' : ''), onclick: () => { if (a.id !== state.me.id) { close(); switchTo(a.id); } } },
    avatar(a.avatar_path, 48),
    h('div', { class: 'grow min0' }, h('div', { class: 'strong ellipsis' }, a.username), a.full_name ? h('div', { class: 'small muted ellipsis' }, a.full_name) : null),
    a.id === state.me.id ? h('span', { class: 'acc-check' }, icon('check', 16)) : null);
  const wrap = h('div', { class: 'nv-wrap', onclick: (e) => { if (e.target === wrap) close(); } },
    h('div', { class: 'cs-sheet acc-sheet' },
      h('div', { class: 'cs-grab' }),
      h('div', { class: 'acc-title' }, 'Switch account'),
      h('div', { class: 'acc-list' }, list.map(row)),
      h('button', { class: 'acc-add', onclick: () => { close(); addAccountChoice(); } },
        h('span', { class: 'acc-add-ic' }, icon('add', 22)), h('span', { class: 'strong' }, 'Add account'))));
  document.body.append(wrap);
  window.addEventListener('hashchange', close, { once: true });
}

function addAccountChoice() {
  const close = () => wrap.remove();
  const wrap = h('div', { class: 'nv-wrap', onclick: (e) => { if (e.target === wrap) close(); } },
    h('div', { class: 'cs-sheet acc-sheet' },
      h('div', { class: 'cs-grab' }),
      h('div', { class: 'acc-title' }, 'Add account'),
      h('p', { class: 'muted small center acc-note' }, `You stay logged in to @${state.me.username}. Switch between accounts any time from your profile.`),
      h('button', { class: 'btn primary block acc-btn', onclick: () => { close(); addAccountScreen('signin'); } }, 'Log in to an existing account'),
      h('button', { class: 'btn ghost block acc-btn', onclick: () => { close(); addAccountScreen('signup'); } }, 'Create a new account')));
  document.body.append(wrap);
}

// Separate client so signing in to another account never touches the current session
function tempClient() {
  return createClient(SUPABASE_URL, SUPABASE_KEY, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
}

export function addAccountScreen(mode = 'signin') {
  const client = tempClient();
  const close = () => wrap.remove();
  const email = h('input', { class: 'input', type: 'email', placeholder: 'Email', autocomplete: 'off', required: true });
  const pass = h('input', { class: 'input', type: 'password', placeholder: 'Password', autocomplete: mode === 'signin' ? 'current-password' : 'new-password', required: true });
  const fullName = h('input', { class: 'input', placeholder: 'Full name', maxlength: 60 });
  const username = h('input', { class: 'input', placeholder: 'Username', maxlength: 30, autocapitalize: 'off', required: true });
  const hint = h('span', { class: 'small muted' });
  const btn = h('button', { class: 'btn primary block', type: 'submit' }, mode === 'signin' ? 'Log in' : 'Sign up');
  username.oninput = debounce(async () => {
    const v = username.value.trim().toLowerCase();
    if (!v) return hint.textContent = '';
    const { data } = await sb.rpc('username_available', { p_username: v });
    hint.textContent = data ? 'Available' : 'Not available. Use 3-30 characters: a-z, 0-9, dot, underscore.';
    hint.className = 'small ' + (data ? 'ok-text' : 'danger-text');
  }, 350);
  const form = h('form', { class: 'col gap' }, ...(mode === 'signup' ? [fullName, username, hint] : []), email, pass, btn);
  const body = h('div', { class: 'auth' },
    h('h1', { class: 'brand' }, APP_NAME),
    h('p', { class: 'muted center' }, mode === 'signin' ? 'Log in to add another account on this device.' : 'Create a new account and add it to this device.'),
    h('div', { class: 'card' }, form),
    h('div', { class: 'card center' }, mode === 'signin' ? 'New here? ' : 'Have an account? ',
      h('button', { class: 'link-btn strong', type: 'button', onclick: () => { close(); addAccountScreen(mode === 'signin' ? 'signup' : 'signin'); } }, mode === 'signin' ? 'Sign up' : 'Log in')));
  const wrap = h('div', { class: 'acc-screen' },
    h('header', { class: 'page-head' },
      h('button', { class: 'icon-btn', 'aria-label': 'Cancel', onclick: close }, icon('x', 24)),
      h('strong', { class: 'grow center' }, 'Add account'), h('span', { style: 'width:38px' })),
    body);
  document.body.append(wrap);
  window.addEventListener('hashchange', close, { once: true });

  form.onsubmit = async (e) => {
    e.preventDefault();
    busy(btn, true);
    try {
      let session;
      if (mode === 'signin') {
        const { data, error } = await client.auth.signInWithPassword({ email: email.value.trim(), password: pass.value });
        if (error) throw error;
        session = data.session;
      } else {
        const u = username.value.trim().toLowerCase();
        const { data: ok } = await sb.rpc('username_available', { p_username: u });
        if (!ok) throw new Error('That username is not available');
        if (pass.value.length < 8) throw new Error('Password must be at least 8 characters');
        const { data, error } = await client.auth.signUp({ email: email.value.trim(), password: pass.value,
          options: { data: { username: u, full_name: fullName.value.trim() }, emailRedirectTo: location.origin + location.pathname } });
        if (error) throw error;
        if (!data.session) {
          body.replaceChildren(h('h1', { class: 'brand' }, APP_NAME),
            h('div', { class: 'card col gap' }, h('strong', {}, 'Check your email'),
              h('p', { class: 'muted' }, `We sent a confirmation link to ${email.value.trim()}. Open it, then come back and use Add account → Log in.`),
              h('button', { class: 'btn ghost block', onclick: close }, `Back to @${state.me.username}`)));
          return;
        }
        session = data.session;
      }
      if (session.user.id === state.me.id) { close(); return toast('You are already using this account'); }
      await rememberCurrent();
      const { data: prof } = await client.from('profiles').select('id,username,full_name,avatar_path').eq('id', session.user.id).maybeSingle();
      const list = load().filter(a => a.id !== session.user.id);
      list.push({ id: session.user.id, username: prof?.username || 'account', full_name: prof?.full_name || '', avatar_path: prof?.avatar_path || null,
        access_token: session.access_token, refresh_token: session.refresh_token });
      store(list);
      toast('Account added');
      await activate(list[list.length - 1]);
    } catch (err) { busy(btn, false); fail(err); }
  };
}
