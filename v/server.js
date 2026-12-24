'use strict';
const path = require('node:path');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const { Server } = require('socket.io');
const { OAuth2Client } = require('google-auth-library');

const envFile = path.join(__dirname, '.env');
if (fs.existsSync(envFile)) process.loadEnvFile(envFile);

const DAY = 86400000;
const hash = t => crypto.createHash('sha256').update(t).digest('hex');
const token = () => crypto.randomBytes(32).toString('base64url');

function createApp({ clientId, dbFile, iceServers, verify }) {
  const db = new DatabaseSync(dbFile);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, google_sub TEXT UNIQUE NOT NULL, email TEXT NOT NULL, name TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, user_id INTEGER, sub TEXT, email TEXT, expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, sender INTEGER NOT NULL, recipient INTEGER NOT NULL, body TEXT NOT NULL, sent INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS blocks(blocker INTEGER, blocked INTEGER, PRIMARY KEY(blocker, blocked));
    CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY, reporter INTEGER, reported INTEGER, reason TEXT, created INTEGER);
  `);
  const q = (sql, ...a) => db.prepare(sql).all(...a);
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const run = (sql, ...a) => db.prepare(sql).run(...a);

  if (!verify) {
    const google = new OAuth2Client();
    verify = async credential => (await google.verifyIdToken({ idToken: credential, audience: clientId })).getPayload();
  }

  const app = express();
  const server = http.createServer(app);

  // Browsers send Origin; it must be this same site.
  const sameOrigin = req => {
    try { return new URL(req.headers.origin).host === req.headers.host; } catch { return false; }
  };
  const io = new Server(server, { maxHttpBufferSize: 1e5, allowRequest: (req, cb) => cb(null, !req.headers.origin || sameOrigin(req)) });

  const sid = req => /(?:^|;\s*)sid=([\w-]+)/.exec(req.headers.cookie || '')?.[1];
  const session = req => {
    const t = sid(req);
    return t ? one('SELECT * FROM sessions WHERE hash=? AND expires>?', hash(t), Date.now()) : undefined;
  };
  const startSession = (req, res, { userId = null, sub = null, email = null }, life) => {
    const t = token();
    run('DELETE FROM sessions WHERE expires<?', Date.now());
    run('INSERT INTO sessions VALUES(?,?,?,?,?)', hash(t), userId, sub, email, Date.now() + life);
    const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
    res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${life / 1000}${secure}`);
  };
  const publicUser = u => ({ id: u.id, name: u.name });

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer-when-downgrade');
    next();
  });
  app.use(express.static(path.join(__dirname, 'public')));
  app.use('/api', express.json({ limit: '10kb' }), (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method === 'POST' && !sameOrigin(req)) return res.status(403).json({ error: 'Bad origin' });
    next();
  });

  app.get('/api/config', (req, res) => res.json({ clientId }));

  app.post('/api/auth/google', async (req, res) => {
    let p;
    try { p = await verify(String(req.body?.credential || '')); } catch { p = null; }
    if (!p?.sub || !p.email_verified) return res.status(401).json({ error: 'Google sign-in failed' });
    const user = one('SELECT * FROM users WHERE google_sub=?', p.sub);
    if (user) {
      startSession(req, res, { userId: user.id }, 30 * DAY);
      return res.json({ user: publicUser(user) });
    }
    startSession(req, res, { sub: p.sub, email: p.email }, DAY / 48);
    res.json({ needSignup: true, suggestedName: String(p.name || '').slice(0, 30) });
  });

  app.post('/api/signup', (req, res) => {
    const s = session(req);
    if (!s?.sub) return res.status(401).json({ error: 'Sign in with Google first' });
    const name = String(req.body?.name || '').trim().slice(0, 30);
    const dob = new Date(String(req.body?.dob || ''));
    const cutoff = new Date();
    cutoff.setFullYear(cutoff.getFullYear() - 18);
    if (!name) return res.status(400).json({ error: 'Enter a display name' });
    if (Number.isNaN(dob.getTime()) || dob.getFullYear() < 1900) return res.status(400).json({ error: 'Check your date of birth' });
    if (dob > cutoff) return res.status(403).json({ error: 'You must be 18 or over to join' });
    run('INSERT OR IGNORE INTO users(google_sub,email,name,created) VALUES(?,?,?,?)', s.sub, s.email, name, Date.now());
    const user = one('SELECT * FROM users WHERE google_sub=?', s.sub);
    run('DELETE FROM sessions WHERE hash=?', s.hash);
    startSession(req, res, { userId: user.id }, 30 * DAY);
    broadcastUsers();
    res.json({ user: publicUser(user) });
  });

  // Everything below needs a registered user.
  const auth = (req, res, next) => {
    const s = session(req);
    req.user = s?.user_id && one('SELECT * FROM users WHERE id=?', s.user_id);
    if (!req.user) return res.status(401).json({ error: 'Not signed in' });
    req.session = s;
    next();
  };
  app.get('/api/me', auth, (req, res) => res.json({ user: publicUser(req.user), iceServers }));
  app.post('/api/logout', auth, (req, res) => {
    run('DELETE FROM sessions WHERE hash=?', req.session.hash);
    io.in('s:' + req.session.hash).disconnectSockets(true);
    res.setHeader('Set-Cookie', 'sid=; Path=/; Max-Age=0');
    res.json({ ok: true });
  });
  app.get('/api/messages/:id', auth, (req, res) => {
    const me = req.user.id, other = Number(req.params.id) || 0;
    if (isBlocked(me, other)) return res.json([]);
    res.json(q(`SELECT * FROM (SELECT id,sender,recipient,body,sent FROM messages
      WHERE (sender=? AND recipient=?) OR (sender=? AND recipient=?) ORDER BY id DESC LIMIT 200) ORDER BY id`, me, other, other, me));
  });

  const isBlocked = (a, b) => !!one('SELECT 1 FROM blocks WHERE (blocker=? AND blocked=?) OR (blocker=? AND blocked=?)', a, b, b, a);
  const online = id => io.sockets.adapter.rooms.has('u:' + id);
  // People who blocked you are hidden. People you blocked stay listed so you can unblock them.
  const usersFor = me => q(`SELECT id,name, EXISTS(SELECT 1 FROM blocks WHERE blocker=? AND blocked=users.id) AS blocked FROM users
      WHERE id<>? AND NOT EXISTS(SELECT 1 FROM blocks WHERE blocker=users.id AND blocked=?) ORDER BY name`, me, me, me)
    .map(u => ({ ...u, blocked: !!u.blocked, online: !u.blocked && online(u.id) }));
  function broadcastUsers() {
    for (const s of io.sockets.sockets.values()) s.emit('users', usersFor(s.data.uid));
  }

  const calls = new Map(); // id -> { from, to, caller, callee, timer }
  const inCall = uid => [...calls.values()].some(c => c.from === uid || c.to === uid);
  function endCall(id, reason) {
    const c = calls.get(id);
    if (!c) return;
    clearTimeout(c.timer);
    calls.delete(id);
    io.to(c.caller).to(c.callee || 'u:' + c.to).emit('call:ended', { id, reason });
  }

  io.use((socket, next) => {
    const s = session(socket.request);
    if (!s?.user_id) return next(new Error('unauthorized'));
    socket.data.uid = s.user_id;
    socket.data.session = s.hash;
    next();
  });

  io.on('connection', socket => {
    const me = socket.data.uid;
    socket.join(['u:' + me, 's:' + socket.data.session]);
    broadcastUsers();

    let windowStart = 0, count = 0;
    const tooFast = () => {
      if (Date.now() - windowStart > 10000) { windowStart = Date.now(); count = 0; }
      return ++count > 20;
    };
    const on = (event, fn) => socket.on(event, (data, ack) => {
      fn(data || {}, typeof ack === 'function' ? ack : () => {});
    });
    const target = id => {
      const uid = Number(id);
      return uid !== me && one('SELECT id,name FROM users WHERE id=?', uid);
    };

    on('msg', ({ to, text }, ack) => {
      const u = target(to), body = String(text || '').trim().slice(0, 1000);
      if (!u || !body || isBlocked(me, u.id)) return ack({ error: 'Message not sent' });
      if (tooFast()) return ack({ error: 'Slow down a little' });
      const sent = Date.now();
      const { lastInsertRowid } = run('INSERT INTO messages(sender,recipient,body,sent) VALUES(?,?,?,?)', me, u.id, body, sent);
      io.to('u:' + me).to('u:' + u.id).emit('msg', { id: Number(lastInsertRowid), sender: me, recipient: u.id, body, sent });
      ack({ ok: true });
    });

    on('call:invite', ({ to }, ack) => {
      const u = target(to);
      if (!u || isBlocked(me, u.id) || !online(u.id)) return ack({ error: 'That person is not available' });
      if (inCall(me) || inCall(u.id)) return ack({ error: 'Busy on another call' });
      if (tooFast()) return ack({ error: 'Slow down a little' });
      const id = token();
      calls.set(id, { from: me, to: u.id, caller: socket.id, callee: null, timer: setTimeout(() => endCall(id, 'No answer'), 45000) });
      io.to('u:' + u.id).emit('call:incoming', { id, from: publicUser(one('SELECT * FROM users WHERE id=?', me)) });
      ack({ id });
    });

    on('call:accept', ({ id }, ack) => {
      const c = calls.get(id);
      if (!c || c.to !== me || c.callee) return ack({ error: 'Call is no longer available' });
      clearTimeout(c.timer);
      c.callee = socket.id;
      socket.to('u:' + me).emit('call:ended', { id, reason: 'Answered on another device' });
      io.to(c.caller).emit('call:accepted', { id });
      ack({ ok: true });
    });

    // Relay WebRTC setup data only between the two sockets on an accepted call.
    on('call:signal', ({ id, data }) => {
      const c = calls.get(id);
      if (!c?.callee) return;
      if (socket.id === c.caller) io.to(c.callee).emit('call:signal', { id, data });
      else if (socket.id === c.callee) io.to(c.caller).emit('call:signal', { id, data });
    });

    on('call:end', ({ id }) => {
      const c = calls.get(id);
      if (c && (socket.id === c.caller || socket.id === c.callee || (c.to === me && !c.callee))) endCall(id, 'Call ended');
    });

    const endCallsWith = uid => {
      for (const [id, c] of calls) if ((c.from === me && c.to === uid) || (c.from === uid && c.to === me)) endCall(id, 'Call ended');
    };
    on('block', ({ id }) => {
      const u = target(id);
      if (!u) return;
      run('INSERT OR IGNORE INTO blocks VALUES(?,?)', me, u.id);
      endCallsWith(u.id);
      broadcastUsers();
    });
    on('unblock', ({ id }) => { run('DELETE FROM blocks WHERE blocker=? AND blocked=?', me, Number(id) || 0); broadcastUsers(); });
    on('report', ({ id, reason }, ack) => {
      const u = target(id);
      if (!u || tooFast()) return ack({ error: 'Report not saved' });
      run('INSERT INTO reports(reporter,reported,reason,created) VALUES(?,?,?,?)', me, u.id, String(reason || '').slice(0, 500), Date.now());
      ack({ ok: true });
    });

    socket.on('disconnect', () => {
      for (const [id, c] of calls) {
        if (c.caller === socket.id || c.callee === socket.id || (c.to === me && !c.callee && !online(me))) endCall(id, 'Connection lost');
      }
      broadcastUsers();
    });
  });

  return { server, io, db };
}

module.exports = { createApp };

if (require.main === module) {
  const { GOOGLE_CLIENT_ID, PORT = 3000, HOST = '127.0.0.1', TURN_URL, TURN_USERNAME, TURN_CREDENTIAL } = process.env;
  if (!GOOGLE_CLIENT_ID) {
    console.error('Missing GOOGLE_CLIENT_ID. Copy .env.example to .env and follow README.md.');
    process.exit(1);
  }
  const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
  if (TURN_URL) iceServers.push({ urls: TURN_URL.split(','), username: TURN_USERNAME, credential: TURN_CREDENTIAL });
  const { server } = createApp({ clientId: GOOGLE_CLIENT_ID, dbFile: path.join(__dirname, 'glimmo.db'), iceServers });
  server.listen(Number(PORT), HOST, () => console.log(`Glimmo is running at http://localhost:${PORT}`));
}
