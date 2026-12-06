// Voice and video calls: WebRTC between the two phones, Supabase for ringing and signalling.
import { sb, state, h, icon, toast, fail, avatar, signUrls } from './core.js';

const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }] };
const RING_TIMEOUT = 40000;
let session = null;     // the one call in progress
let incomingSub = null;

// ---------- tones (generated, no audio files) ----------
let audioCtx = null;
function tone(pattern) {
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    audioCtx.resume?.();
  } catch { return () => {}; }
  let stopped = false, timer = null;
  const play = () => {
    if (stopped) return;
    const t0 = audioCtx.currentTime;
    for (const [freq, start, dur] of pattern.notes) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = freq; o.type = 'sine';
      g.gain.setValueAtTime(0, t0 + start);
      g.gain.linearRampToValueAtTime(0.12, t0 + start + 0.02);
      g.gain.linearRampToValueAtTime(0, t0 + start + dur);
      o.connect(g).connect(audioCtx.destination);
      o.start(t0 + start); o.stop(t0 + start + dur + 0.05);
    }
    timer = setTimeout(play, pattern.every);
  };
  play();
  return () => { stopped = true; clearTimeout(timer); };
}
const RINGBACK = { every: 3000, notes: [[440, 0, 0.9], [480, 0, 0.9]] };
const RINGTONE = { every: 2000, notes: [[880, 0, 0.18], [660, 0.22, 0.18], [880, 0.5, 0.18], [660, 0.72, 0.18]] };

// ---------- incoming calls listener (started after login) ----------
export function initCalls() {
  if (incomingSub) sb.removeChannel(incomingSub);
  incomingSub = sb.channel('incoming-calls-' + state.me.id)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'calls', filter: 'callee_id=eq.' + state.me.id }, ({ new: row }) => onIncoming(row))
    .subscribe();
}
export function stopCalls() {
  if (incomingSub) { sb.removeChannel(incomingSub); incomingSub = null; }
  session?.end('ended');
}

async function onIncoming(row) {
  if (row.status !== 'ringing' || Date.now() - new Date(row.created_at).getTime() > 60000) return;
  if (session) { await sb.from('calls').update({ status: 'busy' }).eq('id', row.id); return; }
  const { data: peer } = await sb.from('profiles').select('id,username,full_name,avatar_path').eq('id', row.caller_id).maybeSingle();
  if (!peer) return;
  await signUrls([peer.avatar_path]);
  new CallSession({ row, peer, isCaller: false }).showIncoming();
}

// ---------- start an outgoing call ----------
export async function startCall(peer, conversationId, video) {
  if (session) return toast('You are already in a call');
  if (!navigator.mediaDevices?.getUserMedia || !window.RTCPeerConnection) return toast('Calls are not supported in this browser', 'error');
  let local;
  try { local = await getMedia(video, 'user'); }
  catch { return toast(video ? 'Allow camera and microphone access to video call' : 'Allow microphone access to call', 'error'); }
  const { data: row, error } = await sb.from('calls').insert({ conversation_id: conversationId, callee_id: peer.id, video }).select().single();
  if (error) { local.getTracks().forEach(t => t.stop()); return fail(error); }
  await signUrls([peer.avatar_path]);
  const s = new CallSession({ row, peer, isCaller: true });
  s.local = local;
  s.startOutgoing();
}

function getMedia(video, facing) {
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
    video: video ? { facingMode: facing, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
  });
}
const fmt = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

class CallSession {
  constructor({ row, peer, isCaller }) {
    session = this;
    Object.assign(this, { row, peer, isCaller, video: row.video, id: row.id, pc: null, local: null, channel: null,
      statusSub: null, stopTone: null, ringTimer: null, clock: null, startedAt: 0, pendingIce: [], ended: false,
      micOn: true, camOn: true, facing: 'user', logged: false });
    this.buildUI();
    this.watchStatus();
  }

  // ---------- UI ----------
  buildUI() {
    const p = this.peer;
    this.remoteVideo = h('video', { class: 'call-remote', playsinline: true, autoplay: true });
    this.localVideo = h('video', { class: 'call-local', playsinline: true, autoplay: true }); this.localVideo.muted = true;
    this.remoteAudio = h('audio', { autoplay: true });
    this.statusEl = h('div', { class: 'call-status' });
    this.controls = h('div', { class: 'call-controls' });
    this.el = h('div', { class: 'call' + (this.video ? ' video' : '') },
      this.remoteVideo, this.localVideo, this.remoteAudio,
      h('div', { class: 'call-info' }, avatar(p.avatar_path, 104), h('div', { class: 'call-name' }, p.full_name || p.username), this.statusEl),
      this.controls);
    document.body.append(this.el);
  }
  setStatus(t) { this.statusEl.textContent = t; }
  btn(name, label, onclick, cls = '') {
    return h('button', { class: 'call-btn ' + cls, 'aria-label': label, onclick }, icon(name, 26), h('span', {}, label));
  }
  drawInCallControls() {
    const ctrls = [
      this.btn(this.micOn ? 'mic' : 'micOff', this.micOn ? 'Mute' : 'Unmute', () => this.toggleMic(), this.micOn ? '' : 'off'),
    ];
    if (this.video) {
      ctrls.push(this.btn(this.camOn ? 'video' : 'videoOff', this.camOn ? 'Camera off' : 'Camera on', () => this.toggleCam(), this.camOn ? '' : 'off'));
      ctrls.push(this.btn('flip', 'Flip', () => this.flipCam()));
    }
    ctrls.push(this.btn('phoneOff', 'End', () => this.hangUp(), 'end'));
    this.controls.replaceChildren(...ctrls);
  }
  showIncoming() {
    this.setStatus(this.video ? 'Incoming video call' : 'Incoming voice call');
    this.controls.replaceChildren(
      this.btn('phoneOff', 'Decline', () => this.decline(), 'end'),
      this.btn(this.video ? 'video' : 'phone', 'Accept', () => this.accept(), 'accept'));
    this.stopTone = tone(RINGTONE);
    navigator.vibrate?.([400, 300, 400, 300, 400]);
    this.ringTimer = setTimeout(() => this.finish('missed'), RING_TIMEOUT + 5000);
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      const n = new Notification((this.peer.full_name || this.peer.username) + ' is calling', { body: this.video ? 'Video call' : 'Voice call', tag: 'call-' + this.id });
      n.onclick = () => { window.focus(); n.close(); };
    }
  }
  startOutgoing() {
    this.showLocal();
    this.setStatus('Calling...');
    this.controls.replaceChildren(this.btn('phoneOff', 'Cancel', () => this.hangUp(), 'end'));
    this.stopTone = tone(RINGBACK);
    this.ringTimer = setTimeout(() => this.finish('missed'), RING_TIMEOUT);
    this.joinChannel();
  }
  showLocal() {
    if (this.video && this.local) { this.localVideo.srcObject = this.local; this.el.classList.add('has-local'); }
  }

  // ---------- signalling ----------
  watchStatus() {
    this.statusSub = sb.channel('call-status-' + this.id)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'calls', filter: 'id=eq.' + this.id }, ({ new: r }) => {
        this.row = r;
        if (r.status === 'accepted' && this.isCaller) { this.stopRinging(); this.setStatus('Connecting...'); }
        if (['declined', 'missed', 'ended', 'busy', 'failed'].includes(r.status)) this.cleanup(r.status);
      })
      .subscribe();
  }
  async joinChannel() {
    try { await sb.realtime.setAuth?.(); } catch {}
    this.channel = sb.channel('call:' + this.id, { config: { private: true, broadcast: { self: false, ack: true } } });
    this.channel
      .on('broadcast', { event: 'ready' }, () => { if (this.isCaller) this.makeOffer(); })
      .on('broadcast', { event: 'sdp' }, ({ payload }) => this.onSdp(payload))
      .on('broadcast', { event: 'ice' }, ({ payload }) => this.onIce(payload))
      .on('broadcast', { event: 'bye' }, () => this.cleanup('ended'))
      .subscribe((status) => {
        if (status === 'SUBSCRIBED' && !this.isCaller) this.send('ready', {});
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') { toast('Call connection failed', 'error'); this.finish('failed'); }
      });
  }
  send(event, payload) { this.channel?.send({ type: 'broadcast', event, payload }); }
  makePc() {
    const pc = new RTCPeerConnection(ICE);
    this.local.getTracks().forEach(t => pc.addTrack(t, this.local));
    pc.onicecandidate = (e) => { if (e.candidate) this.send('ice', e.candidate.toJSON()); };
    pc.ontrack = (e) => {
      const stream = e.streams[0];
      if (this.video) this.remoteVideo.srcObject = stream; else this.remoteAudio.srcObject = stream;
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'connected' && !this.startedAt) this.onConnected();
      if (pc.connectionState === 'failed') { toast('Could not connect. The network may be blocking direct calls.', 'error'); this.finish('failed'); }
    };
    this.pc = pc;
    return pc;
  }
  async makeOffer() {
    if (this.pc) return;
    const pc = this.makePc();
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    this.send('sdp', pc.localDescription.toJSON());
  }
  async onSdp(desc) {
    try {
      if (desc.type === 'offer') {
        const pc = this.pc || this.makePc();
        await pc.setRemoteDescription(desc);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        this.send('sdp', pc.localDescription.toJSON());
      } else if (desc.type === 'answer' && this.pc) {
        await this.pc.setRemoteDescription(desc);
      }
      for (const c of this.pendingIce.splice(0)) await this.pc.addIceCandidate(c).catch(() => {});
    } catch (e) { console.error(e); this.finish('failed'); }
  }
  async onIce(c) {
    if (!this.pc || !this.pc.remoteDescription) { this.pendingIce.push(c); return; }
    await this.pc.addIceCandidate(c).catch(() => {});
  }
  onConnected() {
    this.startedAt = Date.now();
    this.el.classList.add('live');
    this.drawInCallControls();
    const tick = () => this.setStatus(fmt(Math.floor((Date.now() - this.startedAt) / 1000)));
    tick(); this.clock = setInterval(tick, 1000);
  }

  // ---------- actions ----------
  stopRinging() { this.stopTone?.(); this.stopTone = null; clearTimeout(this.ringTimer); navigator.vibrate?.(0); }
  async accept() {
    this.stopRinging();
    try { this.local = await getMedia(this.video, 'user'); }
    catch { toast('Allow microphone' + (this.video ? ' and camera' : '') + ' access to answer', 'error'); return this.decline(); }
    this.showLocal();
    const { error } = await sb.from('calls').update({ status: 'accepted' }).eq('id', this.id);
    if (error) { fail(error); return this.cleanup('failed'); }
    this.setStatus('Connecting...');
    this.controls.replaceChildren(this.btn('phoneOff', 'End', () => this.hangUp(), 'end'));
    this.joinChannel();
  }
  async decline() { this.stopRinging(); await sb.from('calls').update({ status: 'declined' }).eq('id', this.id); this.cleanup('declined'); }
  hangUp() { this.finish(this.row.status === 'ringing' ? 'missed' : 'ended'); }
  async finish(status) {
    if (this.ended) return;
    this.send('bye', {});
    await sb.from('calls').update({ status }).eq('id', this.id).then(() => {}, () => {});
    this.cleanup(status);
  }
  end(status) { this.finish(status); }
  toggleMic() { this.micOn = !this.micOn; this.local?.getAudioTracks().forEach(t => { t.enabled = this.micOn; }); this.drawInCallControls(); }
  toggleCam() { this.camOn = !this.camOn; this.local?.getVideoTracks().forEach(t => { t.enabled = this.camOn; }); this.el.classList.toggle('cam-off', !this.camOn); this.drawInCallControls(); }
  async flipCam() {
    try {
      this.facing = this.facing === 'user' ? 'environment' : 'user';
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: this.facing } });
      const track = s.getVideoTracks()[0];
      const sender = this.pc?.getSenders().find(x => x.track?.kind === 'video');
      await sender?.replaceTrack(track);
      this.local.getVideoTracks().forEach(t => { this.local.removeTrack(t); t.stop(); });
      this.local.addTrack(track);
      track.enabled = this.camOn;
      this.localVideo.srcObject = this.local;
      this.localVideo.classList.toggle('back', this.facing === 'environment');
    } catch { toast('Could not switch camera', 'error'); }
  }

  // ---------- teardown + chat log ----------
  async cleanup(status) {
    if (this.ended) return;
    this.ended = true;
    this.stopRinging();
    clearInterval(this.clock);
    this.local?.getTracks().forEach(t => t.stop());
    try { this.pc?.close(); } catch {}
    if (this.channel) sb.removeChannel(this.channel);
    if (this.statusSub) sb.removeChannel(this.statusSub);
    const labels = { declined: 'Call declined', missed: this.isCaller ? 'No answer' : 'Missed call', busy: 'Busy', failed: 'Call failed', ended: 'Call ended' };
    this.setStatus(labels[status] || 'Call ended');
    this.controls.replaceChildren();
    setTimeout(() => this.el.remove(), 1200);
    if (session === this) session = null;
    // The caller writes the call into the chat history once
    if (this.isCaller && !this.logged) {
      this.logged = true;
      sb.from('messages').insert({ conversation_id: this.row.conversation_id, call_id: this.id }).then(({ error }) => { if (error) console.error(error); });
    }
  }
}

// ---------- call entries in chat history ----------
export function callLabel(c, meId) {
  const outgoing = c.caller_id === meId;
  const kind = c.video ? 'Video call' : 'Voice call';
  if (c.status === 'accepted' || c.status === 'ended') {
    const secs = c.answered_at && c.ended_at ? Math.max(1, Math.round((new Date(c.ended_at) - new Date(c.answered_at)) / 1000)) : 0;
    return { title: kind, sub: secs ? fmt(secs) : (c.status === 'accepted' ? 'Ongoing' : ''), missed: false };
  }
  if (c.status === 'missed') return { title: outgoing ? kind : 'Missed ' + kind.toLowerCase(), sub: outgoing ? 'No answer' : '', missed: !outgoing };
  if (c.status === 'declined') return { title: kind, sub: outgoing ? 'Declined' : 'You declined', missed: false };
  if (c.status === 'busy') return { title: kind, sub: 'Busy', missed: false };
  if (c.status === 'failed') return { title: kind, sub: 'Could not connect', missed: false };
  return { title: kind, sub: 'Ringing', missed: false };
}
