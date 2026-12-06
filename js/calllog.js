// Call log: every voice and video call you made or received, with a clear sign for each outcome.
import { sb, state, h, icon, go, fail, avatar, signUrls, clock } from './core.js';
import { startCall } from './calls.js';

const SEEN_KEY = 'lumen.callsSeen';
const STALE_RING_MS = 2 * 60 * 1000;   // a call still "ringing" after this never got answered

const durationText = (c) => {
  if (!c.answered_at || !c.ended_at) return '';
  const s = Math.max(1, Math.round((new Date(c.ended_at) - new Date(c.answered_at)) / 1000));
  if (s < 60) return s + ' sec';
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return r ? `${m} min ${r} sec` : `${m} min`;
  return `${Math.floor(m / 60)} h ${m % 60} min`;
};

// What happened from my side of the call
export function callKind(c, meId) {
  const out = c.caller_id === meId;
  const stale = c.status === 'ringing' && Date.now() - new Date(c.created_at) > STALE_RING_MS;
  const st = stale ? 'missed' : c.status;
  if (st === 'ringing' || st === 'accepted') return { key: 'live', label: st === 'accepted' ? 'In progress' : 'Ringing', sign: 'live', out };
  if (out) {
    if (st === 'ended') return { key: 'out', label: 'Outgoing', sign: 'out', out };
    if (st === 'declined') return { key: 'out-declined', label: 'Declined by them', sign: 'declined', out };
    if (st === 'busy') return { key: 'out-busy', label: 'Busy', sign: 'unanswered', out };
    if (st === 'failed') return { key: 'failed', label: 'Could not connect', sign: 'failed', out };
    return { key: 'no-answer', label: 'No answer', sign: 'unanswered', out };
  }
  if (st === 'ended') return { key: 'in', label: 'Incoming', sign: 'in', out };
  if (st === 'declined') return { key: 'in-declined', label: 'You declined', sign: 'declined', out };
  if (st === 'failed') return { key: 'failed', label: 'Could not connect', sign: 'failed', out };
  return { key: 'missed', label: 'Missed', sign: 'missed', out };   // missed or busy
}

const SIGNS = {
  in: { ic: 'callIn', title: 'Incoming call you answered' },
  out: { ic: 'callOut', title: 'Outgoing call that was answered' },
  missed: { ic: 'callMissed', title: 'Missed call' },
  unanswered: { ic: 'callNoAnswer', title: 'Outgoing call nobody answered' },
  declined: { ic: 'phoneOff', title: 'Declined call' },
  failed: { ic: 'info', title: 'Call could not connect' },
  live: { ic: 'phone', title: 'Call in progress' },
};

// Missed calls since the call log was last opened (for the badge in the inbox header)
export async function unseenMissedCount() {
  let seen = 0;
  try { seen = Number(localStorage.getItem(SEEN_KEY + ':' + state.me.id) || 0); } catch {}
  const since = new Date(Math.max(seen, Date.now() - 30 * 86400000)).toISOString();
  const { data } = await sb.from('calls').select('id,caller_id,callee_id,status,created_at')
    .eq('callee_id', state.me.id).gt('created_at', since).in('status', ['missed', 'busy', 'ringing']).limit(100);
  return (data || []).filter(c => callKind(c, state.me.id).key === 'missed').length;
}

const FILTERS = [['all', 'All'], ['missed', 'Missed'], ['in', 'Incoming'], ['out', 'Outgoing']];
const matches = (f, k) => f === 'all' || (f === 'missed' ? k.key === 'missed'
  : f === 'in' ? !k.out : k.out);

export async function viewCallLog(root) {
  try { localStorage.setItem(SEEN_KEY + ':' + state.me.id, String(Date.now())); } catch {}
  let filter = 'all';
  const chips = h('div', { class: 'cl-filters' });
  const list = h('div', { class: 'cl-list' }, h('div', { class: 'spinner' }));
  const moreBtn = h('button', { class: 'btn ghost block cl-more', hidden: true }, 'Show older calls');
  root.append(
    h('header', { class: 'page-head' },
      h('button', { class: 'icon-btn', 'aria-label': 'Back', onclick: () => go('#/inbox') }, icon('back', 26)),
      h('strong', { class: 'grow center' }, 'Calls'), h('span', { style: 'width:40px' })),
    chips, list, moreBtn,
    h('div', { class: 'cl-legend' }, ...['in', 'out', 'missed', 'unanswered', 'declined'].map(k =>
      h('span', { class: 'cl-legend-item' }, sign(k), { in: 'Answered', out: 'Called out', missed: 'Missed', unanswered: 'No answer', declined: 'Declined' }[k]))));

  const all = [];
  let oldest = null;
  const drawChips = () => chips.replaceChildren(...FILTERS.map(([k, label]) =>
    h('button', { class: 'cat-chip' + (filter === k ? ' on' : ''), onclick: () => { filter = k; drawChips(); draw(); } }, label)));
  drawChips();

  async function load() {
    let q = sb.from('calls')
      .select('id,conversation_id,caller_id,callee_id,video,status,created_at,answered_at,ended_at,' +
        'caller:profiles!calls_caller_id_fkey(id,username,full_name,avatar_path),callee:profiles!calls_callee_id_fkey(id,username,full_name,avatar_path)')
      .or(`caller_id.eq.${state.me.id},callee_id.eq.${state.me.id}`)
      .order('created_at', { ascending: false }).limit(60);
    if (oldest) q = q.lt('created_at', oldest);
    const { data, error } = await q;
    if (error) { list.replaceChildren(); return fail(error); }
    await signUrls(data.map(c => (c.caller_id === state.me.id ? c.callee : c.caller)?.avatar_path));
    all.push(...data);
    if (data.length) oldest = data[data.length - 1].created_at;
    moreBtn.hidden = data.length < 60;
    draw();
  }
  moreBtn.onclick = async () => { moreBtn.disabled = true; await load(); moreBtn.disabled = false; };

  function dayLabel(ts) {
    const d = new Date(ts), today = new Date(); today.setHours(0, 0, 0, 0);
    const day = new Date(d); day.setHours(0, 0, 0, 0);
    const diff = Math.round((today - day) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    if (diff < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: d.getFullYear() === today.getFullYear() ? undefined : 'numeric' });
  }

  function draw() {
    const rows = all.map(c => ({ c, k: callKind(c, state.me.id) })).filter(({ k }) => matches(filter, k));
    if (!rows.length) {
      const empty = { all: 'No calls yet', missed: 'No missed calls', in: 'No incoming calls', out: 'No outgoing calls' }[filter];
      list.replaceChildren(h('div', { class: 'pick-empty' }, icon('phone', 38), h('strong', {}, empty),
        h('p', { class: 'muted small' }, 'Voice and video calls from your chats show up here.')));
      return;
    }
    const out = []; let lastDay = '';
    for (const { c, k } of rows) {
      const dl = dayLabel(c.created_at);
      if (dl !== lastDay) { out.push(h('div', { class: 'cl-day' }, dl)); lastDay = dl; }
      out.push(row(c, k));
    }
    list.replaceChildren(...out);
  }

  function row(c, k) {
    const peer = c.caller_id === state.me.id ? c.callee : c.caller;
    if (!peer) return null;
    const dur = durationText(c);
    return h('div', { class: 'cl-row k-' + k.sign },
      h('button', { class: 'cl-main', onclick: () => go('#/c/' + c.conversation_id), 'aria-label': `Open chat with ${peer.username}` },
        h('span', { class: 'cl-av' }, avatar(peer.avatar_path, 48), h('span', { class: 'cl-type', title: c.video ? 'Video call' : 'Voice call' }, icon(c.video ? 'video' : 'phone', 11))),
        h('span', { class: 'cl-text' },
          h('strong', { class: 'cl-name' }, peer.full_name || peer.username),
          h('span', { class: 'cl-sub' }, sign(k.sign), h('span', { class: 'cl-label' }, k.label), h('span', { class: 'muted' }, ' · ' + (c.video ? 'Video' : 'Voice') + (dur ? ' · ' + dur : ''))))),
      h('span', { class: 'cl-time muted small' }, clock(c.created_at)),
      h('button', { class: 'icon-btn cl-call', 'aria-label': `${c.video ? 'Video' : 'Voice'} call ${peer.username}`, title: 'Call back',
        onclick: () => startCall(peer, c.conversation_id, c.video) }, icon(c.video ? 'video' : 'phone', 22)));
  }

  await load();
}

function sign(kind) {
  const s = SIGNS[kind];
  return h('span', { class: 'cl-sign s-' + kind, title: s.title, 'aria-label': s.title }, icon(s.ic, 13));
}
