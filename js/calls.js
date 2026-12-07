// Voice and video calls: WebRTC between the two phones, Supabase for ringing and signalling.
import { sb, state, h, icon, toast, fail, avatar, signUrls, mediaUrl, go, modal } from './core.js';
import { player } from './player.js';

const ICE = { iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }] };
const RING_TIMEOUT = 40000;
let session = null;     // the one call in progress
let incomingSub = null;

// ---------- sound (generated, no audio files) ----------
let audioCtx = null;
function ctx() {
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); audioCtx.resume?.(); return audioCtx; }
  catch { return null; }
}
function tone(pattern) {
  const ac = ctx(); if (!ac) return () => {};
  let stopped = false, timer = null;
  const play = () => {
    if (stopped) return;
    const t0 = ac.currentTime;
    for (const [freq, start, dur, vol = 0.12, type = 'sine'] of pattern.notes) {
      const o = ac.createOscillator(), g = ac.createGain();
      o.frequency.value = freq; o.type = type;
      g.gain.setValueAtTime(0, t0 + start);
      g.gain.linearRampToValueAtTime(vol, t0 + start + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0008, t0 + start + dur);
      o.connect(g).connect(ac.destination);
      o.start(t0 + start); o.stop(t0 + start + dur + 0.05);
    }
    if (pattern.every) timer = setTimeout(play, pattern.every);
  };
  play();
  return () => { stopped = true; clearTimeout(timer); };
}
const RINGBACK = { every: 3000, notes: [[440, 0, 1.1, 0.07], [480, 0, 1.1, 0.07]] };
// A bright marimba-like phrase for the person being called
const RINGTONE = { every: 2600, notes: [
  [784, 0, 0.35, 0.16, 'triangle'], [988, 0.16, 0.35, 0.16, 'triangle'], [1175, 0.32, 0.35, 0.16, 'triangle'], [1568, 0.48, 0.6, 0.14, 'triangle'],
  [1175, 0.9, 0.35, 0.12, 'triangle'], [1568, 1.06, 0.7, 0.12, 'triangle']] };
const CONNECT = { notes: [[660, 0, 0.18, 0.08], [990, 0.12, 0.3, 0.08]] };
const HANGUP = { notes: [[620, 0, 0.18, 0.08], [440, 0.14, 0.32, 0.08]] };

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
  player.pause();   // a call takes over the sound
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
      micOn: true, camOn: true, facing: 'user', logged: false, speaker: !!row.video, held: false, outputs: [], peerState: null });
    this.buildUI();
    this.watchStatus();
  }

  // ---------- UI ----------
  buildUI() {
    const p = this.peer, name = p.full_name || p.username;
    this.remoteVideo = h('video', { class: 'call-remote', playsinline: true, autoplay: true }); this.remoteVideo.muted = true;
    this.localVideo = h('video', { class: 'call-local', playsinline: true, autoplay: true }); this.localVideo.muted = true;
    this.remoteAudio = h('audio', { autoplay: true }); this.remoteAudio.muted = true;
    this.statusEl = h('div', { class: 'call-status' });
    this.badges = h('div', { class: 'call-badges' });
    this.quality = h('div', { class: 'call-quality', title: 'Connection' }, h('i'), h('i'), h('i'));
    this.controls = h('div', { class: 'call-controls' });
    this.bottom = h('div', { class: 'call-bottom' }, this.controls);
    this.bg = h('div', { class: 'call-bg' });
    if (p.avatar_path) mediaUrl(p.avatar_path).then(u => { if (u) this.bg.style.backgroundImage = `url("${u}")`; });
    this.av = avatar(p.avatar_path, 128);
    this.avWrap = h('div', { class: 'call-av' }, h('span', { class: 'ring r1' }), h('span', { class: 'ring r2' }), h('span', { class: 'ring r3' }), h('span', { class: 'voice' }), this.av);
    this.miniBtn = h('button', { class: 'call-top-btn', 'aria-label': 'Minimize call', title: 'Minimize', onclick: () => this.minimize(true) }, icon('chevDown', 26));
    this.chatBtn = h('button', { class: 'call-top-btn', 'aria-label': 'Open chat', title: 'Open chat', onclick: () => { this.minimize(true); go('#/c/' + this.row.conversation_id); } }, icon('comment', 22));
    this.pill = h('button', { class: 'call-pill', onclick: () => this.minimize(false) },
      avatar(p.avatar_path, 30), h('span', { class: 'call-pill-text' }, h('strong', {}, name), this.pillStatus = h('span', {}, '')), h('span', { class: 'call-pill-eq' }, h('i'), h('i'), h('i'), h('i')));
    this.el = h('div', { class: 'call ringing' + (this.video ? ' video' : '') + (this.isCaller ? ' outgoing' : ' incoming') },
      this.bg, h('div', { class: 'call-aurora' }), h('div', { class: 'call-shade' }),
      this.remoteVideo, this.localVideo, this.remoteAudio,
      h('div', { class: 'call-top' }, this.miniBtn,
        h('div', { class: 'call-top-mid' }, h('span', { class: 'call-secure' }, icon('lock', 12), (this.video ? 'Video call' : 'Voice call') + ' · encrypted'), this.quality),
        this.chatBtn),
      h('div', { class: 'call-hero' }, this.avWrap, h('div', { class: 'call-name' }, name), this.statusEl, this.badges),
      this.bottom, this.pill);
    this.makeDraggable(this.localVideo);
    document.body.append(this.el);
    requestAnimationFrame(() => this.el.classList.add('in'));
  }
  setStatus(t, dots = false) {
    this.statusEl.replaceChildren(t, dots ? h('span', { class: 'dots' }, h('i'), h('i'), h('i')) : '');
    this.pillStatus.textContent = t;
  }
  btn(name, label, onclick, cls = '') {
    return h('button', { class: 'call-btn ' + cls, 'aria-label': label, 'aria-pressed': cls.includes('on') ? 'true' : null, onclick }, h('span', { class: 'cb-ic' }, icon(name, 26)), h('span', { class: 'cb-label' }, label));
  }
  drawControls() {
    const live = !!this.startedAt;
    const ctrls = [
      this.btn('volume', 'Speaker', () => this.toggleSpeaker(), this.speaker ? 'on' : ''),
      this.btn(this.micOn ? 'mic' : 'micOff', this.micOn ? 'Mute' : 'Muted', () => this.toggleMic(), this.micOn ? '' : 'on'),
    ];
    if (this.video) {
      ctrls.push(this.btn(this.camOn ? 'video' : 'videoOff', this.camOn ? 'Camera' : 'Camera off', () => this.toggleCam(), this.camOn ? '' : 'on'));
      ctrls.push(this.btn('flip', 'Flip', () => this.flipCam()));
    }
    if (live) ctrls.push(this.btn('pause', this.held ? 'On hold' : 'Hold', () => this.toggleHold(), this.held ? 'on' : ''));
    if (this.outputs.length > 1) ctrls.push(this.btn('more', 'Audio', () => this.pickOutput()));
    this.controls.className = 'call-controls grid n' + ctrls.length;
    this.controls.replaceChildren(...ctrls);
    this.bottom.replaceChildren(this.controls, h('button', { class: 'call-end', 'aria-label': this.isCaller && !live ? 'Cancel call' : 'End call', onclick: () => this.hangUp() }, icon('phoneOff', 30)));
  }
  showIncoming() {
    this.setStatus(this.video ? 'Video call' : 'Voice call');
    this.statusEl.classList.add('incoming-label');
    this.stopTone = tone(RINGTONE);
    navigator.vibrate?.([500, 300, 500, 300, 500, 300, 500]);
    this.ringTimer = setTimeout(() => this.finish('missed'), RING_TIMEOUT + 5000);
    this.bottom.replaceChildren(
      h('div', { class: 'call-quick' },
        h('button', { class: 'call-quick-btn', onclick: () => this.replyWithMessage() }, h('span', { class: 'cb-ic sm' }, icon('comment', 22)), 'Message'),
        h('button', { class: 'call-quick-btn decline', onclick: () => this.decline() }, h('span', { class: 'cb-ic sm' }, icon('phoneOff', 22)), 'Decline')),
      this.slider());
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
      const n = new Notification((this.peer.full_name || this.peer.username) + ' is calling', { body: this.video ? 'Video call' : 'Voice call', tag: 'call-' + this.id });
      n.onclick = () => { window.focus(); n.close(); };
    }
  }
  slider() {
    const knob = h('div', { class: 'slide-knob', tabindex: 0, role: 'slider', 'aria-label': 'Slide to answer', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': 0 }, icon(this.video ? 'video' : 'phone', 26));
    const label = h('span', { class: 'slide-label' }, 'slide to answer');
    const fill = h('div', { class: 'slide-fill' });
    const track = h('div', { class: 'slide-track' }, fill, label, h('span', { class: 'slide-arrows' }, icon('back', 18, 'flip'), icon('back', 18, 'flip')), knob);
    let startX = 0, dx = 0, max = 0, dragging = false, done = false;
    const set = (x) => {
      dx = Math.max(0, Math.min(max, x));
      const f = max ? dx / max : 0;
      knob.style.transform = `translateX(${dx}px)`;
      fill.style.width = `calc(${dx}px + 64px)`;
      label.style.opacity = String(1 - f * 1.4);
      knob.setAttribute('aria-valuenow', String(Math.round(f * 100)));
    };
    const answer = () => {
      if (done) return; done = true;
      track.classList.add('done'); set(max);
      navigator.vibrate?.(30);
      setTimeout(() => this.accept(), 180);
    };
    knob.addEventListener('pointerdown', (e) => {
      if (done) return;
      max = track.clientWidth - knob.offsetWidth - 12;
      dragging = true; startX = e.clientX - dx; knob.setPointerCapture(e.pointerId);
      track.classList.add('dragging');
    });
    knob.addEventListener('pointermove', (e) => { if (dragging) set(e.clientX - startX); });
    const release = () => {
      if (!dragging) return; dragging = false; track.classList.remove('dragging');
      if (dx >= max * 0.82) answer(); else set(0);
    };
    knob.addEventListener('pointerup', release);
    knob.addEventListener('pointercancel', release);
    knob.addEventListener('keydown', (e) => { if (['Enter', ' ', 'ArrowRight'].includes(e.key)) { e.preventDefault(); max = track.clientWidth - knob.offsetWidth - 12; answer(); } });
    setTimeout(() => knob.focus({ preventScroll: true }), 300);
    return track;
  }
  async replyWithMessage() {
    const replies = ["Can't talk right now. I'll call you back.", 'On my way.', 'Can you text me instead?', "I'm in a meeting, talk later."];
    const m = modal('Reply with a message', h('div', { class: 'sheet' }, replies.map(r =>
      h('button', { class: 'sheet-item', onclick: async () => {
        m.close();
        const { error } = await sb.from('messages').insert({ conversation_id: this.row.conversation_id, body: r });
        if (error) fail(error); else toast('Message sent');
        this.decline();
      } }, r))));
  }
  startOutgoing() {
    this.showLocal();
    this.setStatus('Calling', true);
    this.drawControls();
    this.stopTone = tone(RINGBACK);
    this.ringTimer = setTimeout(() => this.finish('missed'), RING_TIMEOUT);
    this.joinChannel();
    this.findOutputs();
  }
  showLocal() {
    if (this.video && this.local) { this.localVideo.srcObject = this.local; this.el.classList.add('has-local'); }
    if (this.local) this.watchLevel(this.local, (v) => this.el.style.setProperty('--me', v.toFixed(3)));
  }
  minimize(on) { this.el.classList.toggle('mini', on); }
  makeDraggable(el) {
    // Picture-in-picture self view: drag anywhere, snaps to the nearest corner
    let pos = { x: 0, y: 0 }, start = null;
    el.addEventListener('pointerdown', (e) => {
      if (!this.el.classList.contains('live')) return;
      start = { x: e.clientX - pos.x, y: e.clientY - pos.y }; el.setPointerCapture(e.pointerId); el.classList.add('dragging');
    });
    el.addEventListener('pointermove', (e) => {
      if (!start) return;
      pos = { x: e.clientX - start.x, y: e.clientY - start.y };
      el.style.transform = `translate(${pos.x}px, ${pos.y}px)`;
    });
    const drop = () => {
      if (!start) return; start = null; el.classList.remove('dragging');
      const r = el.getBoundingClientRect();
      const home = { left: r.left - pos.x, top: r.top - pos.y };   // where CSS puts it (top right)
      const goLeft = r.left + r.width / 2 < innerWidth / 2, goTop = r.top + r.height / 2 < innerHeight / 2;
      const x = goLeft ? 16 - home.left : 0;
      const y = goTop ? 0 : (innerHeight - r.height - 190) - home.top;
      pos = { x, y };
      el.style.transform = `translate(${x}px, ${y}px)`;
    };
    el.addEventListener('pointerup', drop);
    el.addEventListener('pointercancel', drop);
  }

  // ---------- audio: speaker, output devices, voice levels ----------
  playRemote(stream) {
    this.remoteStream = stream;
    const ac = ctx();
    // Chrome only feeds a remote WebRTC stream into Web Audio while a media element holds it
    this.remoteAudio.srcObject = stream;
    if (!stream.getAudioTracks().length) return;           // wait for the audio track
    if (!ac) { this.remoteAudio.muted = false; return; }
    try {
      this.remoteSrc?.disconnect();
      this.remoteSrc = ac.createMediaStreamSource(stream);
      this.gain = this.gain || ac.createGain();
      this.gain.connect(ac.destination);
      this.remoteSrc.connect(this.gain);
      this.applyVolume();
      this.watchLevel(stream, (v) => { this.el.style.setProperty('--them', v.toFixed(3)); this.el.classList.toggle('talking', v > 0.12); });
    } catch { this.remoteAudio.muted = false; }
  }
  applyVolume() {
    const v = this.held ? 0 : this.speaker ? 2.2 : 0.75;
    if (this.gain) this.gain.gain.setTargetAtTime(v, audioCtx.currentTime, 0.05);
    else this.remoteAudio.volume = Math.min(1, v);
  }
  toggleSpeaker() { this.speaker = !this.speaker; this.applyVolume(); this.drawControls(); }
  async findOutputs() {
    try {
      if (!audioCtx?.setSinkId) return;
      const devs = await navigator.mediaDevices.enumerateDevices();
      this.outputs = devs.filter(d => d.kind === 'audiooutput' && d.label);
      if (this.outputs.length > 1 && !this.ended) this.drawControls();
    } catch {}
  }
  pickOutput() {
    const m = modal('Play call audio on', h('div', { class: 'sheet' }, this.outputs.map(d =>
      h('button', { class: 'sheet-item', onclick: async () => {
        m.close();
        try { await audioCtx.setSinkId(d.deviceId === 'default' ? '' : d.deviceId); toast(d.label); }
        catch { toast('Could not switch audio output', 'error'); }
      } }, d.label))));
  }
  watchLevel(stream, cb) {
    const ac = ctx(); if (!ac || !stream.getAudioTracks().length) return;
    try {
      const an = ac.createAnalyser(); an.fftSize = 512;
      ac.createMediaStreamSource(stream).connect(an);
      const buf = new Uint8Array(an.fftSize);
      let smooth = 0;
      const loop = () => {
        if (this.ended) return;
        an.getByteTimeDomainData(buf);
        let sum = 0; for (const b of buf) { const x = (b - 128) / 128; sum += x * x; }
        const rms = Math.min(1, Math.sqrt(sum / buf.length) * 4.5);
        smooth = smooth * 0.75 + rms * 0.25;
        cb(smooth);
        requestAnimationFrame(loop);
      };
      loop();
    } catch {}
  }

  // ---------- what the other person is doing ----------
  sendState() { this.send('state', { mic: this.micOn, cam: this.camOn, hold: this.held }); }
  onPeerState(st) {
    this.peerState = st;
    const first = (this.peer.full_name || this.peer.username).split(' ')[0];
    const b = [];
    if (st.hold) b.push(h('span', { class: 'call-badge' }, icon('pause', 13), `${first} put you on hold`));
    else {
      if (!st.mic) b.push(h('span', { class: 'call-badge' }, icon('micOff', 13), `${first} is muted`));
      if (this.video && !st.cam) b.push(h('span', { class: 'call-badge' }, icon('videoOff', 13), 'Camera off'));
    }
    this.badges.replaceChildren(...b);
    this.el.classList.toggle('peer-cam-off', this.video && (!st.cam || st.hold));
  }
  async watchQuality() {
    if (!this.pc || this.ended) return;
    try {
      const stats = await this.pc.getStats();
      let rtt = null, lost = 0, recv = 0;
      stats.forEach(r => {
        if (r.type === 'candidate-pair' && r.state === 'succeeded' && r.nominated && r.currentRoundTripTime != null) rtt = r.currentRoundTripTime;
        if (r.type === 'inbound-rtp' && r.kind === 'audio') { lost = r.packetsLost || 0; recv = r.packetsReceived || 0; }
      });
      const dl = lost - (this.lastLost || 0), dr = recv - (this.lastRecv || 0);
      this.lastLost = lost; this.lastRecv = recv;
      const loss = dr + dl > 0 ? dl / (dr + dl) : 0;
      const level = rtt == null ? 3 : (rtt > 0.45 || loss > 0.08) ? 1 : (rtt > 0.2 || loss > 0.025) ? 2 : 3;
      this.quality.dataset.level = String(level);
      this.quality.title = level === 3 ? 'Good connection' : level === 2 ? 'Fair connection' : 'Poor connection';
      this.el.classList.toggle('weak', level === 1);
    } catch {}
  }

  // ---------- signalling ----------
  watchStatus() {
    this.statusSub = sb.channel('call-status-' + this.id)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'calls', filter: 'id=eq.' + this.id }, ({ new: r }) => {
        this.row = r;
        if (r.status === 'accepted' && this.isCaller) { this.stopRinging(); this.setStatus('Connecting', true); }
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
      .on('broadcast', { event: 'state' }, ({ payload }) => this.onPeerState(payload || {}))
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
      if (this.video) this.remoteVideo.srcObject = stream;
      if (e.track.kind === 'audio') this.playRemote(stream);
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
    this.el.classList.remove('ringing');
    this.el.classList.add('live');
    tone(CONNECT);
    navigator.vibrate?.(40);
    this.drawControls();
    this.sendState();
    const tick = () => { if (!this.held) this.setStatus(fmt(Math.floor((Date.now() - this.startedAt) / 1000))); };
    tick(); this.clock = setInterval(tick, 1000);
    this.watchQuality(); this.qualityTimer = setInterval(() => this.watchQuality(), 2000);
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
    this.statusEl.classList.remove('incoming-label');
    this.el.classList.add('answered');
    this.setStatus('Connecting', true);
    this.drawControls();
    this.joinChannel();
    this.findOutputs();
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
  applyTracks() {
    this.local?.getAudioTracks().forEach(t => { t.enabled = this.micOn && !this.held; });
    this.local?.getVideoTracks().forEach(t => { t.enabled = this.camOn && !this.held; });
  }
  toggleMic() { this.micOn = !this.micOn; this.applyTracks(); this.drawControls(); this.sendState(); navigator.vibrate?.(15); }
  toggleCam() { this.camOn = !this.camOn; this.applyTracks(); this.el.classList.toggle('cam-off', !this.camOn); this.drawControls(); this.sendState(); }
  toggleHold() {
    this.held = !this.held;
    this.applyTracks(); this.applyVolume();
    this.el.classList.toggle('held', this.held);
    if (this.held) this.setStatus('On hold');
    this.drawControls(); this.sendState();
  }
  async flipCam() {
    try {
      this.facing = this.facing === 'user' ? 'environment' : 'user';
      const s = await navigator.mediaDevices.getUserMedia({ video: { facingMode: this.facing } });
      const track = s.getVideoTracks()[0];
      const sender = this.pc?.getSenders().find(x => x.track?.kind === 'video');
      await sender?.replaceTrack(track);
      this.local.getVideoTracks().forEach(t => { this.local.removeTrack(t); t.stop(); });
      this.local.addTrack(track);
      track.enabled = this.camOn && !this.held;
      this.localVideo.srcObject = this.local;
      this.localVideo.classList.toggle('back', this.facing === 'environment');
    } catch { toast('Could not switch camera', 'error'); }
  }

  // ---------- teardown + chat log ----------
  async cleanup(status) {
    if (this.ended) return;
    this.ended = true;
    this.stopRinging();
    clearInterval(this.clock); clearInterval(this.qualityTimer);
    if (status === 'ended' || this.startedAt) tone(HANGUP);
    try { this.remoteSrc?.disconnect(); this.gain?.disconnect(); } catch {}
    this.local?.getTracks().forEach(t => t.stop());
    try { this.pc?.close(); } catch {}
    if (this.channel) sb.removeChannel(this.channel);
    if (this.statusSub) sb.removeChannel(this.statusSub);
    const labels = { declined: this.isCaller ? 'Call declined' : 'Declined', missed: this.isCaller ? 'No answer' : 'Missed call', busy: 'Busy on another call', failed: 'Call failed', ended: 'Call ended' };
    const dur = this.startedAt ? ' · ' + fmt(Math.floor((Date.now() - this.startedAt) / 1000)) : '';
    this.setStatus((labels[status] || 'Call ended') + dur);
    this.badges.replaceChildren();
    this.bottom.replaceChildren();
    this.el.classList.remove('mini', 'live', 'ringing', 'talking');
    this.el.classList.add('over');
    setTimeout(() => { this.el.classList.remove('in'); setTimeout(() => this.el.remove(), 400); }, 1500);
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
