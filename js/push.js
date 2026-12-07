// Phone notifications (Web Push): messages, activity and calls reach you even when Lumen is closed.
import { sb, state } from './core.js';

const VAPID_PUBLIC = 'BBhiBNCIQFaBPjIiMs9OTqc0P0E5OpPgJV7q5tTZElDib_XkwEu1co0pzhavJLyHn7y6np0Hw-1PuXK0nnls6Ak';   // public half of the app's push key; the private half stays on the server
const toBytes = (b64) => { const s = atob((b64 + '='.repeat((4 - b64.length % 4) % 4)).replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(s, c => c.charCodeAt(0)); };

export const push = {
  supported: () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window,
  // iPhones only allow notifications once the app is added to the home screen
  needsInstall: () => /iphone|ipad|ipod/i.test(navigator.userAgent) && !(navigator.standalone || matchMedia('(display-mode: standalone)').matches),
  permission: () => ('Notification' in window ? Notification.permission : 'denied'),
  async subscription() {
    if (!this.supported()) return null;
    const reg = await navigator.serviceWorker.ready;
    return reg.pushManager.getSubscription();
  },
  async enabled() { return this.permission() === 'granted' && !!(await this.subscription()); },
  async enable() {
    if (!this.supported()) throw new Error('This browser cannot show notifications');
    if (this.needsInstall()) throw new Error('On iPhone, add Lumen to your home screen first (Share, then Add to Home Screen), then turn this on there');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') throw new Error('Notifications are blocked. Allow them for this site in your browser settings');
    const reg = await navigator.serviceWorker.ready;
    const sub = (await reg.pushManager.getSubscription()) || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: toBytes(VAPID_PUBLIC) });
    await save(sub);
  },
  async disable() {
    const sub = await this.subscription();
    if (!sub) return;
    await sb.from('push_subscriptions').delete().eq('endpoint', sub.endpoint);
    await sub.unsubscribe().catch(() => {});
  },
  // Before logging out or switching account: this phone should stop getting the old account's notifications
  async detach() {
    const sub = await this.subscription().catch(() => null);
    if (sub) await sb.from('push_subscriptions').delete().eq('endpoint', sub.endpoint).then(() => {}, () => {});
  },
  // After logging in: keep this phone linked to the account that is now signed in
  async sync() {
    if (!this.supported() || this.permission() !== 'granted' || !state.me) return;
    const sub = await this.subscription().catch(() => null);
    if (sub) await save(sub).catch(() => {});
  },
};
async function save(sub) {
  const j = sub.toJSON();
  await sb.from('push_subscriptions').delete().eq('endpoint', j.endpoint).then(() => {}, () => {});
  const { error } = await sb.from('push_subscriptions').insert({ endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth });
  if (error && error.code !== '23505') throw error;
}
