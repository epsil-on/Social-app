// Sends phone notifications (Web Push) for new messages, activity, incoming calls and water reminders.
// Called by database triggers with a shared secret; never called by the app directly.
import { createClient } from 'npm:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
let config: Record<string, string> | null = null;
async function getConfig() {
  if (!config) {
    const { data, error } = await admin.rpc('push_config');
    if (error) throw error;
    config = data;
    webpush.setVapidDetails('mailto:push@lumen.app', config!.vapid_public, config!.vapid_private);
  }
  return config!;
}
const name = (p: { full_name?: string | null; username?: string } | null) => p?.full_name || p?.username || 'Someone';
const clip = (s: string, n = 120) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

type Push = { user: string; title: string; body: string; url: string; tag: string; call?: boolean };

async function forMessage(id: string): Promise<Push[]> {
  const { data: m } = await admin.from('messages').select('id,conversation_id,sender_id,body,media_type,shared_post_id,share').eq('id', id).maybeSingle();
  if (!m) return [];
  const [{ data: conv }, { data: sender }, { data: members }] = await Promise.all([
    admin.from('conversations').select('is_group,title').eq('id', m.conversation_id).maybeSingle(),
    admin.from('profiles').select('username,full_name').eq('id', m.sender_id).maybeSingle(),
    admin.from('conversation_members').select('user_id,muted,is_locked,status').eq('conversation_id', m.conversation_id),
  ]);
  const what = m.body ? clip(m.body) : m.media_type === 'image' ? 'Sent a photo' : m.media_type === 'video' ? 'Sent a video'
    : m.media_type === 'audio' ? 'Sent a voice message' : m.share?.kind === 'pin' ? 'Shared an idea' : m.share?.kind === 'track' ? 'Shared a song'
    : m.shared_post_id ? 'Shared a post' : 'New message';
  return (members || []).filter((x) => x.user_id !== m.sender_id && !x.muted).map((x) => {
    const locked = x.is_locked;   // locked chats never show who or what
    const request = x.status === 'pending';
    return {
      user: x.user_id,
      title: locked ? 'Lumen' : conv?.is_group ? (conv.title || 'Group') : name(sender),
      body: locked ? 'New message' : request ? `${name(sender)} wants to send you a message` : (conv?.is_group ? `${name(sender)}: ` : '') + what,
      url: locked ? '#/inbox' : '#/c/' + m.conversation_id,
      tag: 'chat-' + m.conversation_id,
    };
  });
}

const ACTIVITY: Record<string, string> = {
  like: 'liked your post', comment: 'commented: ', follow: 'started following you', follow_request: 'wants to follow you',
  follow_accept: 'accepted your follow request', note_reaction: 'reacted to your note: ', repost: 'reposted your reel',
};
async function forNotification(id: string): Promise<Push[]> {
  const { data: n } = await admin.from('notifications').select('id,user_id,actor_id,type,post_id,body').eq('id', id).maybeSingle();
  if (!n || n.user_id === n.actor_id) return [];
  const { data: actor } = await admin.from('profiles').select('username,full_name').eq('id', n.actor_id).maybeSingle();
  const text = (ACTIVITY[n.type] || 'interacted with you') + (n.body && /: $/.test(ACTIVITY[n.type] || '') ? clip(n.body, 80) : '');
  return [{ user: n.user_id, title: 'Lumen', body: `${name(actor)} ${text}`,
    url: n.post_id ? '#/p/' + n.post_id : n.type.startsWith('follow') ? '#/u/' + actor?.username : '#/notifications', tag: 'activity-' + n.id }];
}

async function forCall(id: string): Promise<Push[]> {
  const { data: c } = await admin.from('calls').select('id,caller_id,callee_id,video,status,conversation_id').eq('id', id).maybeSingle();
  if (!c || c.status !== 'ringing') return [];
  const [{ data: caller }, { data: mem }] = await Promise.all([
    admin.from('profiles').select('username,full_name').eq('id', c.caller_id).maybeSingle(),
    admin.from('conversation_members').select('muted').eq('conversation_id', c.conversation_id).eq('user_id', c.callee_id).maybeSingle(),
  ]);
  if (mem?.muted) return [];
  return [{ user: c.callee_id, title: name(caller), body: c.video ? 'Incoming video call' : 'Incoming voice call', url: '#/inbox', tag: 'call-' + c.id, call: true }];
}

// Water reminder from the 15-minute schedule (send_water_reminders): only while below today's goal
const litres = (ml: number) => `${(ml / 1000).toFixed(2).replace(/0$/, '').replace(/\.0$/, '')} L`;
async function forWater(userId: string): Promise<Push[]> {
  const { data: s } = await admin.from('health_settings').select('water_goal_ml,tz,water_reminders').eq('user_id', userId).maybeSingle();
  if (!s?.water_reminders) return [];
  let day: string;
  try { day = new Intl.DateTimeFormat('en-CA', { timeZone: s.tz }).format(new Date()); } catch { day = new Date().toISOString().slice(0, 10); }
  const { data: logs } = await admin.from('water_logs').select('amount_ml').eq('user_id', userId).eq('day', day);
  const total = (logs || []).reduce((a, l) => a + l.amount_ml, 0), left = s.water_goal_ml - total;
  if (left <= 0) return [];
  const body = !total ? `Start with a glass of water. Today's goal is ${litres(s.water_goal_ml)}.`
    : left <= s.water_goal_ml * 0.25 ? `Almost there: ${litres(total)} of ${litres(s.water_goal_ml)}. Only ${litres(left)} to go.`
    : `You are at ${litres(total)} of ${litres(s.water_goal_ml)} today. A glass now keeps you on track.`;
  return [{ user: userId, title: 'Time for some water', body, url: '#/water', tag: 'water' }];
}

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  try {
    const cfg = await getConfig();
    if (req.headers.get('x-hook-secret') !== cfg.push_hook_secret) return new Response('Forbidden', { status: 403 });
    const { kind, id } = await req.json();
    const pushes = kind === 'messages' ? await forMessage(id) : kind === 'notifications' ? await forNotification(id) : kind === 'calls' ? await forCall(id) : kind === 'water' ? await forWater(id) : [];
    if (!pushes.length) return new Response(JSON.stringify({ sent: 0 }));
    const { data: subs } = await admin.from('push_subscriptions').select('endpoint,user_id,p256dh,auth').in('user_id', [...new Set(pushes.map((p) => p.user))]);
    let sent = 0;
    await Promise.all((subs || []).map(async (s) => {
      for (const p of pushes.filter((x) => x.user === s.user_id)) {
        try {
          await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
            JSON.stringify({ title: p.title, body: p.body, url: p.url, tag: p.tag, call: !!p.call }),
            { TTL: p.call ? 45 : 3600, urgency: p.call ? 'high' : 'normal' });
          sent++;
        } catch (e) {
          const code = (e as { statusCode?: number }).statusCode;
          if (code === 404 || code === 410) await admin.from('push_subscriptions').delete().eq('endpoint', s.endpoint);   // phone unsubscribed
        }
      }
    }));
    return new Response(JSON.stringify({ sent }), { headers: { 'Content-Type': 'application/json' } });
  } catch (e) {
    console.error(e);
    return new Response(JSON.stringify({ error: 'failed' }), { status: 500 });
  }
});
