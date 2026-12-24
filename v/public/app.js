'use strict';
/* global io, google */
const app = document.getElementById('app');
const overlay = document.getElementById('overlay');

// Builds elements with text nodes only, so names and messages can never inject HTML.
function h(tag, props = {}, ...kids) {
  const el = Object.assign(document.createElement(tag), props);
  el.append(...kids.filter(k => k !== null && k !== false && k !== undefined));
  return el;
}
const button = (label, className, onclick) => h('button', { type: 'button', className, textContent: label, onclick });

let toastTimer;
function toast(message) {
  const t = document.getElementById('toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3500);
}

async function api(url, body) {
  const res = await fetch(url, body && { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { status: res.status });
  return data;
}

let me, socket, iceServers, users = [], openId = null, call = null;
const unread = {};

/* ---------- sign in and sign up ---------- */
async function boot() {
  try {
    const data = await api('/api/me');
    me = data.user;
    iceServers = data.iceServers;
    connect();
  } catch (e) {
    if (e.status === 401) return showLogin();
    app.replaceChildren(h('p', { className: 'pad', textContent: 'Cannot reach the server. Reload to try again.' }));
  }
}

async function showLogin() {
  const slot = h('div', { id: 'gbtn' });
  app.replaceChildren(h('div', { className: 'pad' },
    h('h1', { textContent: 'Glimmo ✦' }),
    h('p', { className: 'mute', textContent: 'Message and video call people. Adults only (18+).' }),
    slot));
  const { clientId } = await api('/api/config');
  const start = () => {
    google.accounts.id.initialize({
      client_id: clientId,
      callback: async ({ credential }) => {
        try {
          const data = await api('/api/auth/google', { credential });
          if (data.needSignup) showSignup(data.suggestedName); else boot();
        } catch (e) { toast(e.message); }
      }
    });
    google.accounts.id.renderButton(slot, { theme: 'outline', size: 'large', width: 280, text: 'continue_with' });
  };
  if (window.google?.accounts) return start();
  document.head.append(h('script', {
    src: 'https://accounts.google.com/gsi/client',
    onload: start,
    onerror: () => toast('Could not load Google sign-in')
  }));
}

function showSignup(suggested) {
  const name = h('input', { id: 'name', maxLength: 30, required: true, value: suggested });
  const dob = h('input', { id: 'dob', type: 'date', required: true });
  const form = h('form', { className: 'pad' },
    h('h1', { textContent: 'Create your account' }),
    h('p', { className: 'mute', textContent: 'You only do this once. Next time, Google sign-in brings you straight in.' }),
    h('label', { htmlFor: 'name', textContent: 'Display name' }), name,
    h('label', { htmlFor: 'dob', textContent: 'Date of birth' }), dob,
    h('p', { className: 'mute', textContent: 'Be respectful. You can block or report anyone.' }),
    h('button', { className: 'btn', textContent: 'Sign up' }));
  form.onsubmit = async e => {
    e.preventDefault();
    try { await api('/api/signup', { name: name.value, dob: dob.value }); boot(); }
    catch (err) { toast(err.message); }
  };
  app.replaceChildren(form);
}

async function logout() {
  await api('/api/logout', {}).catch(() => {});
  window.google?.accounts.id.disableAutoSelect();
  location.reload();
}

/* ---------- people and messages ---------- */
function connect() {
  socket = io();
  socket.on('users', list => {
    users = list;
    if (openId === null) showPeople();
    else {
      const u = users.find(x => x.id === openId);
      if (!u || u.blocked) { openId = null; showPeople(); }
      else document.getElementById('videoBtn').disabled = !u.online;
    }
  });
  socket.on('msg', m => {
    const other = m.sender === me.id ? m.recipient : m.sender;
    if (other === openId) addBubble(m);
    else if (m.sender !== me.id) {
      unread[other] = (unread[other] || 0) + 1;
      if (openId === null) showPeople();
      else toast(`New message from ${users.find(u => u.id === other)?.name || 'someone'}`);
    }
  });
  socket.on('connect', () => { if (openId !== null) openChat(openId); });
  socket.on('disconnect', () => { cleanupCall(); toast('Disconnected. Reconnecting…'); });
  socket.on('connect_error', e => { if (e.message === 'unauthorized') showLogin(); });
  socket.on('call:incoming', incoming);
  socket.on('call:accepted', onAccepted);
  socket.on('call:signal', onSignal);
  socket.on('call:ended', ({ id, reason }) => { if (call?.id === id) { cleanupCall(); toast(reason); } });
}

const avatar = u => h('span', { className: `av${u.online ? ' on' : ''}`, textContent: u.name.slice(0, 1).toUpperCase() });

function showPeople() {
  openId = null;
  const rows = users.map(u => h('div', { className: 'row' },
    h('button', { className: 'open grow', onclick: () => (u.blocked ? toast('Unblock to chat') : openChat(u.id)) },
      avatar(u),
      h('span', { className: 'grow' }, h('b', { textContent: u.name }),
        h('div', { className: 'mute', textContent: u.blocked ? 'Blocked' : u.online ? 'Online' : 'Offline' }))),
    unread[u.id] ? h('span', { className: 'badge', textContent: unread[u.id] }) : null,
    u.blocked ? button('Unblock', 'pill', () => socket.emit('unblock', { id: u.id })) : null));
  app.replaceChildren(
    h('header', {}, h('div', { className: 'grow' }, h('h1', { textContent: 'Glimmo ✦' }), h('div', { className: 'mute', textContent: `Signed in as ${me.name}` })),
      button('Log out', 'pill', logout)),
    h('div', { className: 'list' }, ...(rows.length ? rows : [h('p', { className: 'pad mute', textContent: 'No one else has signed up yet. Share your app address with a friend.' })])));
}

async function openChat(id) {
  const u = users.find(x => x.id === id);
  if (!u) return;
  openId = id;
  delete unread[id];
  const input = h('input', { id: 'text', placeholder: 'Message', maxLength: 1000, autocomplete: 'off' });
  input.setAttribute('aria-label', 'Message');
  const form = h('form', { className: 'bar' }, input, h('button', { className: 'pill main', textContent: 'Send' }));
  form.onsubmit = e => {
    e.preventDefault();
    const text = input.value.trim();
    if (!text) return;
    socket.emit('msg', { to: id, text }, r => { if (r.error) toast(r.error); else input.value = ''; });
  };
  const video = button('📹 Video', 'pill main', () => startCall(u));
  video.id = 'videoBtn';
  video.disabled = !u.online;
  app.replaceChildren(
    h('header', {}, button('‹', 'pill', showPeople), h('b', { className: 'grow', textContent: u.name }), video,
      button('Block', 'pill', () => { socket.emit('block', { id }); toast(`${u.name} blocked`); }),
      button('Report', 'pill', () => report(u))),
    h('div', { id: 'thread' }),
    form);
  try {
    const history = await api(`/api/messages/${id}`);
    if (openId === id) history.forEach(addBubble);
  } catch (e) { toast(e.message); }
}

function addBubble(m) {
  const thread = document.getElementById('thread');
  if (!thread || thread.querySelector(`[data-id="${m.id}"]`)) return;
  const bubble = h('div', { className: `bubble${m.sender === me.id ? ' me' : ''}`, textContent: m.body, title: new Date(m.sent).toLocaleString() });
  bubble.dataset.id = m.id;
  // Keep database order even if a new message arrives while history is loading.
  const after = [...thread.children].find(c => Number(c.dataset.id) > m.id);
  thread.insertBefore(bubble, after || null);
  thread.scrollTop = thread.scrollHeight;
}

function report(u) {
  const reason = h('input', { placeholder: 'What happened?', maxLength: 500 });
  overlay.className = '';
  overlay.replaceChildren(h('h1', { textContent: `Report ${u.name}` }), reason,
    h('div', { className: 'controls' },
      button('Cancel', 'ctl', () => { overlay.hidden = true; }),
      button('Send report', 'ctl red', () => {
        socket.emit('report', { id: u.id, reason: reason.value }, r => toast(r.error || 'Report saved'));
        overlay.hidden = true;
      })));
  reason.style.color = 'var(--ink)';
  overlay.hidden = false;
}

/* ---------- video calls (WebRTC, peer to peer) ---------- */
async function getMedia() {
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('Video needs https, or localhost on this computer');
  try { return await navigator.mediaDevices.getUserMedia({ video: true, audio: true }); }
  catch { throw new Error('Allow camera and microphone access to make calls'); }
}

async function startCall(u) {
  if (call) return;
  const mine = call = { name: u.name, queue: [] };
  try { mine.stream = await getMedia(); }
  catch (e) { call = null; return toast(e.message); }
  if (call !== mine) return stop(mine);
  showCall('Ringing…');
  socket.emit('call:invite', { to: u.id }, r => {
    if (call !== mine) { if (r.id) socket.emit('call:end', { id: r.id }); return; }
    if (r.error) { cleanupCall(); return toast(r.error); }
    mine.id = r.id;
  });
}

function incoming({ id, from }) {
  if (call) return; // Another tab or device may still answer it.
  call = { id, name: from.name, queue: [] };
  overlay.className = '';
  overlay.replaceChildren(h('h1', { textContent: from.name }), h('p', { textContent: 'Incoming video call' }),
    h('div', { className: 'controls' },
      button('Decline', 'ctl red', hangUp),
      button('Accept', 'ctl green', accept)));
  overlay.hidden = false;
}

async function accept() {
  const mine = call;
  if (!mine || mine.accepting) return;
  mine.accepting = true;
  try { mine.stream = await getMedia(); }
  catch (e) { if (call === mine) hangUp(); return toast(e.message); }
  if (call !== mine) return stop(mine);
  showCall('Connecting…');
  createPeer();
  socket.emit('call:accept', { id: mine.id }, r => { if (r.error && call === mine) { cleanupCall(); toast(r.error); } });
}

async function onAccepted({ id }) {
  if (call?.id !== id) return;
  setStatus('Connecting…');
  createPeer();
  const pc = call.pc;
  await pc.setLocalDescription(await pc.createOffer());
  socket.emit('call:signal', { id, data: { description: pc.localDescription } });
}

function createPeer() {
  const current = call;
  const pc = current.pc = new RTCPeerConnection({ iceServers });
  current.stream.getTracks().forEach(t => pc.addTrack(t, current.stream));
  pc.onicecandidate = e => { if (e.candidate) socket.emit('call:signal', { id: current.id, data: { candidate: e.candidate } }); };
  pc.ontrack = e => { document.getElementById('remote').srcObject = e.streams[0]; };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'connected') setStatus('Connected');
    if (pc.connectionState === 'failed') setStatus('Could not connect. These networks may need a TURN server.');
  };
  // Signals are handled one at a time, in arrival order.
  current.chain = Promise.resolve();
  current.queue.splice(0).forEach(data => handleSignal(current, data));
}

function onSignal({ id, data }) {
  if (call?.id !== id) return;
  if (call.pc) handleSignal(call, data); else call.queue.push(data);
}

function handleSignal(current, { description, candidate }) {
  const pc = current.pc;
  current.chain = current.chain.then(async () => {
    if (description) {
      await pc.setRemoteDescription(description);
      if (description.type === 'offer') {
        await pc.setLocalDescription(await pc.createAnswer());
        socket.emit('call:signal', { id: current.id, data: { description: pc.localDescription } });
      }
    } else if (candidate) await pc.addIceCandidate(candidate);
  }).catch(e => console.warn('Signal error', e));
}

function showCall(status) {
  const remote = h('video', { id: 'remote', autoplay: true, playsInline: true });
  const local = h('video', { id: 'local', autoplay: true, playsInline: true, muted: true });
  local.srcObject = call.stream;
  const toggle = (label, kind) => button(label, 'ctl', e => {
    call.stream.getTracks().filter(t => t.kind === kind).forEach(t => { t.enabled = !t.enabled; e.target.classList.toggle('off', !t.enabled); });
  });
  overlay.className = 'call';
  overlay.replaceChildren(remote, local,
    h('div', { className: 'info' }, h('h1', { textContent: call.name }), h('p', { id: 'status', textContent: status })),
    h('div', { className: 'controls' }, toggle('Mic', 'audio'), button('Hang up', 'ctl red', hangUp), toggle('Camera', 'video')));
  overlay.hidden = false;
}

function setStatus(text) { const s = document.getElementById('status'); if (s) s.textContent = text; }
function stop(c) { c.stream?.getTracks().forEach(t => t.stop()); c.pc?.close(); }
function cleanupCall() {
  if (!call) return;
  stop(call);
  call = null;
  overlay.hidden = true;
  overlay.replaceChildren();
}
function hangUp() {
  if (call?.id) socket.emit('call:end', { id: call.id });
  cleanupCall();
}

boot();
