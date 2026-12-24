// Strangers on Air — server.
// Serves the website from ./public and, over WebSocket, handles: accounts, random
// voice/text matching with filters, WebRTC call setup, friends, private messages,
// direct friend calls, mini-game relay, blocking, reports and moderation.
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { createStore } = require('./db');
const mod = require('./moderation');

const PORT = process.env.PORT || 3000;
const HTTPS_PORT = process.env.HTTPS_PORT || 3443;
const PUBLIC_DIR = path.join(__dirname, 'public');
const CERT_FILE = path.join(__dirname, 'certs', 'dev.pfx');
const ROUND_SECONDS = 180;
const EXCHANGE_SECONDS = 600; // language exchange: 5 minutes in each language
const EXCHANGE_LANGS = new Set(['en', 'ar', 'fr', 'es', 'de', 'tr', 'pt', 'ru', 'it', 'hi', 'ur', 'id', 'ja', 'ko', 'zh', 'fa', 'nl', 'pl', 'sw']);
function exchangePrefs(x) {
  if (!x || typeof x !== 'object') return null;
  const speak = String(x.speak || ''), learn = String(x.learn || '');
  if (!EXCHANGE_LANGS.has(speak) || !EXCHANGE_LANGS.has(learn) || speak === learn) return null;
  const level = ['beginner', 'intermediate', 'fluent'].includes(x.level) ? x.level : 'beginner';
  return { speak, learn, level };
}

let fileConfig = {};
try { fileConfig = JSON.parse(fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')); } catch {}
const cfg = (envName, fileName) => process.env[envName] || fileConfig[fileName];

const db = createStore({ databaseUrl: cfg('DATABASE_URL', 'databaseUrl'), dataFile: path.join(__dirname, 'data', 'db.json') });

// ---------- Cloudflare Turnstile (bot check) ----------
// Without your own keys, Cloudflare's official TEST keys are used (everyone passes).
const TEST_SITE_KEY = '1x00000000000000000000AA';
const TEST_SECRET = '1x0000000000000000000000000000000AA';
const TURNSTILE_SITE_KEY = cfg('TURNSTILE_SITE_KEY', 'turnstileSiteKey') || TEST_SITE_KEY;
const TURNSTILE_SECRET = cfg('TURNSTILE_SECRET', 'turnstileSecret') || TEST_SECRET;

async function verifyTurnstile(token, ip) {
  if (!token || typeof token !== 'string' || token.length > 2048) return false;
  try {
    const body = new URLSearchParams({ secret: TURNSTILE_SECRET, response: token });
    if (ip) body.set('remoteip', ip);
    const r = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    const data = await r.json();
    return data.success === true;
  } catch (e) {
    console.log('turnstile check failed:', e.message);
    return false;
  }
}

// ---------- legal & safety settings ----------
// Bump TERMS_VERSION whenever the Terms or Privacy Policy change: everyone is asked to accept again.
const TERMS_VERSION = '2026-12-05';
const LEGAL = {
  operator: cfg('OPERATOR_NAME', 'operatorName') || '',     // who runs the site (person or company)
  email: cfg('CONTACT_EMAIL', 'contactEmail') || '',        // safety / legal / law-enforcement contact
  country: cfg('OPERATOR_COUNTRY', 'operatorCountry') || '', // whose laws apply
  termsVersion: TERMS_VERSION,
};
// Private admin page (/admin.html). Off unless ADMIN_KEY is set to a long random secret (24+ characters).
const ADMIN_KEY = String(cfg('ADMIN_KEY', 'adminKey') || '');
const ADMIN_ON = ADMIN_KEY.length >= 24;
const DAY = 24 * 60 * 60 * 1000;
const REPORT_REASONS = new Set(['harassment', 'threats', 'sexual', 'underage', 'personal', 'selfharm', 'spam', 'other']);

// ---------- call relay (TURN) ----------
const ICE_SERVERS = [{ urls: 'stun:stun.l.google.com:19302' }];
const TURN_URL = cfg('TURN_URL', 'turnUrl');
if (TURN_URL) {
  ICE_SERVERS.push({
    urls: TURN_URL.split(',').map((s) => s.trim()),
    username: cfg('TURN_USERNAME', 'turnUsername') || '',
    credential: cfg('TURN_CREDENTIAL', 'turnCredential') || '',
  });
}

function clientIp(req) {
  const sock = (req.socket.remoteAddress || '').replace('::ffff:', '');
  if (process.env.RENDER) {
    // Render sits behind Cloudflare, which always overwrites CF-Connecting-IP with the visitor's real address.
    // X-Forwarded-For's first entry can be typed in by the visitor, so it's only a fallback.
    const cf = String(req.headers['cf-connecting-ip'] || req.headers['true-client-ip'] || '').trim();
    return cf || String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || sock;
  }
  const local = sock === '127.0.0.1' || sock === '::1';
  return (local && req.headers['cf-connecting-ip']) || sock;
}

// ---------- static files ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.png': 'image/png', '.json': 'application/json',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
};
// Security headers sent with every response.
const CSP = [
  "default-src 'self'",
  "script-src 'self' https://challenges.cloudflare.com", // no inline scripts, no eval
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'self' wss: ws:",
  'frame-src https://challenges.cloudflare.com',
  "frame-ancestors 'none'", // nobody can show this site inside their own page
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join('; ');
const SECURITY_HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'microphone=(self), camera=(self), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin',
  ...(process.env.RENDER ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' } : {}),
};
let memberCount = 0;

function serveStatic(req, res) {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  if (req.url === '/config') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    // relayOnly: with a TURN server, calls go through the relay so strangers never see each other's IP address
    return res.end(JSON.stringify({ turnstileSiteKey: TURNSTILE_SITE_KEY, iceServers: ICE_SERVERS, relayOnly: !!TURN_URL, aiModeration: mod.aiEnabled, legal: LEGAL }));
  }
  if (req.url.startsWith('/admin/api/')) return handleAdmin(req, res);
  if (req.url.startsWith('/admin')) res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  const urlPath = decodeURIComponent(req.url.split('?')[0]);
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC_DIR, rel));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
}

// ---------- private admin API (reports, bans, contact messages) ----------
const adminFails = new Map(); // ip -> [timestamps]
function adminAuthorized(req) {
  if (!ADMIN_ON) return false;
  const given = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const a = require('crypto').createHash('sha256').update(given).digest();
  const b = require('crypto').createHash('sha256').update(ADMIN_KEY).digest();
  return require('crypto').timingSafeEqual(a, b);
}
function readJson(req, max = 10_000) {
  return new Promise((resolve) => {
    let body = '';
    req.on('data', (ch) => { body += ch; if (body.length > max) { req.destroy(); resolve(null); } });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve(null); } });
  });
}
async function handleAdmin(req, res) {
  const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(obj)); };
  if (!ADMIN_ON) return json(404, { error: 'Admin is off. Set ADMIN_KEY (24+ characters) to turn it on.' });
  const ip = clientIp(req), now = Date.now();
  const fails = (adminFails.get(ip) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (fails.length >= 10) return json(429, { error: 'Too many wrong keys. Try again in 15 minutes.' });
  if (!adminAuthorized(req)) { fails.push(now); adminFails.set(ip, fails); return json(401, { error: 'Wrong admin key.' }); }
  const route = req.url.split('?')[0];
  try {
    if (req.method === 'GET' && route === '/admin/api/overview') {
      const [reports, contacts, banList] = await Promise.all([db.listReports(300), db.listContacts(100), db.listBans()]);
      const ids = [...new Set(reports.flatMap((r) => [r.reporter, r.reported]).concat(banList.map((b) => b.user_id)))].filter((x) => x && x !== 'deleted-account');
      const ips = await db.lastIps(ids);
      const users = Object.fromEntries((await db.users(ids)).map((u) => [u.id, { username: u.username, avatar: u.avatar, ip: ips[u.id] || '' }]));
      return json(200, { reports, contacts, bans: banList, users, online: [...online.keys()] });
    }
    if (req.method === 'POST' && (route === '/admin/api/ban' || route === '/admin/api/unban')) {
      const m = await readJson(req);
      const userId = m && String(m.userId || '');
      if (!userId) return json(400, { error: 'userId missing' });
      if (route === '/admin/api/unban') { await banUser(userId, 0, 'lifted by admin'); return json(200, { ok: true }); }
      const days = Math.min(3650, Math.max(1, Number(m.days) || 7));
      await banUser(userId, days * DAY, String(m.reason || 'admin').slice(0, 200));
      return json(200, { ok: true });
    }
    // --- live monitor ---
    if (req.method === 'GET' && route === '/admin/api/live') {
      const sessions = [], seen = new Set();
      for (const c of clients.values()) {
        const p = partnerOf(c);
        if (!p || seen.has(c.id) || !c.user || !p.user) continue;
        seen.add(c.id); seen.add(p.id);
        sessions.push({ mode: c.sessionMode, kind: c.sessionKind, since: c.sessionStart || 0,
          a: { id: c.user.id, nick: displayName(c), avatar: c.user.avatar, ip: c.ip }, b: { id: p.user.id, nick: displayName(p), avatar: p.user.avatar, ip: p.ip } });
      }
      sessions.sort((x, y) => x.since - y.since);
      let dbOk = true, dbMs = 0;
      const t0 = Date.now();
      try { await db.countUsers(); dbMs = Date.now() - t0; } catch { dbOk = false; }
      const [openReports, banList, newToday] = await Promise.all([
        db.listReports(500).then((rs) => rs.filter((r) => (r.status || 'open') === 'open').length),
        db.listBans(),
        db.newUsersSince(new Date(new Date().toISOString().slice(0, 10)).getTime()),
      ]);
      return json(200, {
        now: Date.now(), uptime: Math.round(process.uptime()), memoryMb: Math.round(process.memoryUsage().rss / 1048576),
        connections: clients.size, usersOnline: online.size, peakToday: peakToday.n,
        waiting: { voice: queues.voice.length, text: queues.text.length },
        activeCalls: sessions.length, sessions, members: memberCount, newToday, openReports, activeBans: banList.length,
        health: {
          database: { ok: dbOk, kind: db.kind, ms: dbMs, persistent: db.kind === 'postgres' },
          botCheck: { ok: TURNSTILE_SECRET !== TEST_SECRET },
          aiModeration: { ok: !!mod.aiEnabled },
          callRelay: { ok: !!TURN_URL },
          legalInfo: { ok: !!(LEGAL.operator && LEGAL.email && LEGAL.country) },
        },
      });
    }
    if (req.method === 'GET' && route === '/admin/api/stats') {
      const days = Math.min(365, Math.max(7, Number(new URL(req.url, 'http://x').searchParams.get('days')) || 30));
      const from = new Date(Date.now() - (days - 1) * DAY).toISOString().slice(0, 10);
      return json(200, { days, from, rows: await db.statsSince(from) });
    }
    if (req.method === 'GET' && route === '/admin/api/users') {
      const sp = new URL(req.url, 'http://x').searchParams;
      const list = await db.listUsers(String(sp.get('q') || '').trim().replace(/^@/, '').slice(0, 60), 150);
      const [ips, banList] = await Promise.all([db.lastIps(list.map((u) => u.id)), db.listBans()]);
      const banned = new Map(banList.map((b) => [b.user_id, b]));
      return json(200, { users: list.map((u) => ({ id: u.id, username: u.username, avatar: u.avatar, createdAt: u.createdAt, lastSeen: u.lastSeen,
        ip: ips[u.id] || '', online: online.has(u.id), ban: banned.get(u.id) || null })) });
    }
    if (req.method === 'GET' && route === '/admin/api/user') {
      const qy = String(new URL(req.url, 'http://x').searchParams.get('q') || '').trim().replace(/^@/, '').slice(0, 60);
      if (!qy) return json(400, { error: 'Type a username, account ID or IP address.' });
      // Who is behind accounts on an IP address: list them (one account → open it directly).
      const accountsOn = async (ip) => {
        const ids = await db.usersOnIp(ip);
        const [list, bansAll] = [await db.users(ids), await db.listBans()];
        const banned = new Set(bansAll.map((b) => b.user_id));
        return ids.map((id) => list.find((x) => x.id === id)).filter(Boolean)
          .map((x) => ({ id: x.id, username: x.username, avatar: x.avatar, online: online.has(x.id), banned: banned.has(x.id) }));
      };
      if (/^[0-9a-f:.]+$/i.test(qy) && (qy.includes('.') || qy.includes(':')) && qy.length >= 3) {
        const accounts = await accountsOn(qy);
        if (!accounts.length) return json(404, { error: 'No account has used this IP address.' });
        return json(200, { ip: qy, accounts });
      }
      const u = (await db.adminUser(qy)) || (await db.userByName(qy).then((x) => x && db.adminUser(x.id)));
      if (!u) return json(404, { error: 'No account found.' });
      const [reports, madeCount, ban, friends, ips] = await Promise.all([db.reportsAbout(u.id), db.reportsMadeCount(u.id), db.getBan(u.id), db.friendships(u.id), db.ipsOf(u.id)]);
      const conns = [...(online.get(u.id) || [])].map((id) => clients.get(id)).filter(Boolean);
      const inCall = conns.find((c) => c.partner);
      const nowIps = new Set(conns.map((c) => c.ip));
      // Other accounts seen on the same IP addresses (possible second accounts, or just a shared network).
      const others = new Map();
      for (const row of ips.slice(0, 5)) for (const a of await accountsOn(row.ip)) if (a.id !== u.id && !others.has(a.id)) others.set(a.id, { ...a, ip: row.ip });
      return json(200, {
        user: u, ban, reports, reportsMade: madeCount, friends: friends.filter((f) => f.status === 'accepted').length,
        ips: ips.map((x) => ({ ...x, now: nowIps.has(x.ip) })), sameIp: [...others.values()].slice(0, 30),
        online: conns.length > 0, connections: conns.length, searching: conns.some((c) => queues.voice.includes(c.id) || queues.text.includes(c.id)),
        inCall: inCall ? { mode: inCall.sessionMode, kind: inCall.sessionKind, since: inCall.sessionStart, with: partnerOf(inCall) && displayName(partnerOf(inCall)) } : null,
      });
    }
    if (req.method === 'POST' && route === '/admin/api/report-status') {
      const m = await readJson(req);
      if (!m || !['open', 'handled', 'dismissed'].includes(m.status)) return json(400, { error: 'bad status' });
      await db.setReportStatus(Number(m.id), m.status);
      return json(200, { ok: true });
    }
    if (req.method === 'POST' && ['/admin/api/end-session', '/admin/api/disconnect', '/admin/api/delete-user'].includes(route)) {
      const m = await readJson(req);
      const userId = m && String(m.userId || '');
      if (!userId) return json(400, { error: 'userId missing' });
      const conns = [...(online.get(userId) || [])].map((id) => clients.get(id)).filter(Boolean);
      if (route === '/admin/api/end-session') {
        for (const c of conns) { if (c.partner) { endSession(c, 'left'); send(c, { type: 'partner-left', reason: 'left', kind: c.sessionKind }); } removeFromQueues(c); }
        console.log(`ADMIN: ended calls of ${userId}`);
      } else if (route === '/admin/api/disconnect') {
        for (const c of conns) c.ws.close(4000, 'Disconnected by moderator');
        console.log(`ADMIN: disconnected ${userId}`);
      } else {
        await deleteAccount(userId);
        console.log(`ADMIN: deleted account ${userId}`);
      }
      return json(200, { ok: true, affected: conns.length });
    }
    return json(404, { error: 'not found' });
  } catch (e) {
    console.error('admin error:', e.message);
    return json(500, { error: 'server error' });
  }
}

// Delete an account and its data (used by "Delete my account" and by the admin dashboard).
async function deleteAccount(userId) {
  const conns = [...(online.get(userId) || [])].map((id) => clients.get(id)).filter(Boolean);
  for (const o of conns) { endSession(o, 'left'); removeFromQueues(o); }
  const rows = await db.friendships(userId);
  await db.deleteUser(userId);
  bans.delete(userId); recent.delete(userId);
  for (const f of rows) pushFriends(f.a === userId ? f.b : f.a);
  console.log(`ACCOUNT DELETED: ${userId}`);
  for (const o of conns) { send(o, { type: 'account-deleted' }); o.user = null; }
  online.delete(userId);
  statsSoon();
}

// ---------- bans (kept in the database, so they survive restarts) ----------
async function banUser(userId, ms, reason) {
  const until = ms > 0 ? Date.now() + ms : 0;
  if (until) bans.set(userId, until); else bans.delete(userId);
  await db.setBan(userId, until, reason);
  if (!until) return;
  console.log(`BAN: ${userId} for ${Math.round(ms / 3600000)}h (${reason})`);
  db.bumpStat('bans').catch(() => {});
  for (const id of online.get(userId) || []) {
    const c = clients.get(id);
    if (!c) continue;
    endSession(c, 'left'); removeFromQueues(c);
    send(c, { type: 'banned', minutes: Math.ceil(ms / 60000) });
  }
}
function banMinutesLeft(userId) {
  const until = bans.get(userId);
  return until && until > Date.now() ? Math.ceil((until - Date.now()) / 60000) : 0;
}

// ---------- static data ----------
const ADJ = ['Blue', 'Quiet', 'Lucky', 'Sleepy', 'Brave', 'Fuzzy', 'Cosmic', 'Mellow', 'Swift', 'Sunny', 'Misty', 'Jolly', 'Velvet', 'Neon', 'Wild'];
const ANIMAL = ['Otter', 'Falcon', 'Panda', 'Fox', 'Koala', 'Lynx', 'Heron', 'Gecko', 'Moose', 'Owl', 'Walrus', 'Badger', 'Dolphin', 'Yak', 'Raven'];
const AVATARS = ['🦦', '🦊', '🐼', '🦉', '🐬', '🦁', '🐢', '🐙', '🦄', '🐧', '🐨', '🐸', '🐯', '🦋', '🐳'];
const TOPICS = [
  "What's the worst food you've ever eaten?", 'If you could live in any city for a year, where?',
  "What's a skill you'd learn instantly if you could?", 'Best concert or live event you ever went to?',
  'What song is stuck in your head lately?', "What's something small that made you happy this week?",
  'Cats, dogs, or neither — defend your answer.', "What's the most useless talent you have?",
  'If your life had a theme song, what would it be?', "What's a movie everyone loves that you don't?",
  'Describe your perfect lazy day.', 'Would you rather explore space or the deep ocean?',
  "What's the best advice you've ever received?", "What's a hobby you got into and then dropped?",
];
const INTERESTS = new Set(['chill', 'funny', 'deep', 'music', 'gaming', 'study', 'english', 'sports', 'movies', 'tech', 'travel', 'art', 'food', 'books']);
const GENDERS = new Set(['', 'male', 'female', 'other']);
const REACTIONS = new Set(['👋', '😂', '❤️', '🔥', '👏', '😮']);
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const nickname = () => pick(ADJ) + pick(ANIMAL) + Math.floor(10 + Math.random() * 90);
const isCountry = (c) => typeof c === 'string' && /^[A-Z]{2}$/.test(c);
const countryList = (a) => (Array.isArray(a) ? a.filter(isCountry).slice(0, 50) : []);

// ---------- state ----------
let nextConnId = 1, msgSeq = 1, callSeq = 1;
const clients = new Map();           // connId -> client
const online = new Map();            // userId -> Set(connId)
const queues = { voice: [], text: [] };
const recent = new Map();            // userId -> [{userId, nick, avatar, ts}]
const bans = new Map();              // userId -> until (ms)
const calls = new Map();             // callId -> {from, toUser, timer}
const socketsPerIp = new Map();
const MAX_SOCKETS_PER_IP = 6;
const MAX_ACTIONS_PER_MIN = 60;

function send(c, msg) { if (c && c.ws.readyState === 1) c.ws.send(JSON.stringify(msg)); }
function sendUser(userId, msg) { for (const id of online.get(userId) || []) send(clients.get(id), msg); }
const displayName = (c) => (c.user && c.user.username) || c.nick;
const partnerOf = (c) => clients.get(c.partner);

let peakToday = { day: '', n: 0 };
function broadcastStats() {
  const day = new Date().toISOString().slice(0, 10);
  if (peakToday.day !== day) peakToday = { day, n: 0 };
  if (online.size > peakToday.n) { peakToday.n = online.size; db.setPeak(online.size).catch(() => {}); }
  const msg = { type: 'stats', online: clients.size, waiting: queues.voice.length + queues.text.length, members: memberCount };
  for (const c of clients.values()) send(c, msg);
}
let statsTimer = null;
const statsSoon = () => { if (!statsTimer) statsTimer = setTimeout(() => { statsTimer = null; broadcastStats(); }, 400); };

// ---------- matching ----------
function removeFromQueues(c) {
  for (const q of Object.values(queues)) { const i = q.indexOf(c.id); if (i !== -1) q.splice(i, 1); }
}
function shared(a, b) {
  const s = new Set(a.prefs.interests);
  return b.prefs.interests.filter((x) => s.has(x));
}
function wants(a, b) {
  const p = a.prefs, u = b.user;
  if (p.genderPref !== 'any' && u.gender !== p.genderPref) return false;
  if (p.countries.length && !p.countries.includes(u.country)) return false;
  if (u.country && p.exclude.includes(u.country)) return false;
  if (p.similarOnly && !shared(a, b).length) return false;
  return true;
}
function compatible(a, b) {
  if (a.id === b.id || a.user.id === b.user.id) return false;
  if (a.blocks.has(b.user.id) || b.blocks.has(a.user.id)) return false;
  if (a.sessionBlocks.has(b.user.id) || b.sessionBlocks.has(a.user.id)) return false;
  // language exchange: only with another learner whose languages are the mirror of yours
  const ax = a.prefs.exchange, bx = b.prefs.exchange;
  if (!!ax !== !!bx) return false;
  if (ax && (ax.speak !== bx.learn || ax.learn !== bx.speak)) return false;
  if (!ax && a.prefs.lang !== b.prefs.lang && a.prefs.lang !== 'any' && b.prefs.lang !== 'any') return false;
  return wants(a, b) && wants(b, a);
}
function tryMatch(c) {
  const q = queues[c.mode];
  let best = null, bestScore = -1;
  for (const otherId of q) {
    const o = clients.get(otherId);
    if (!o || o.partner || !compatible(c, o)) continue;
    if (c.lastPartner === o.user.id && q.length > 2) continue;
    const score = shared(c, o).length;
    if (score > bestScore) { best = o; bestScore = score; }
  }
  if (!best) return false;
  removeFromQueues(best);
  startSession(c, best, { kind: 'random', mode: c.mode });
  return true;
}
function enqueue(c) {
  if (c.partner) return;
  removeFromQueues(c);
  if (!tryMatch(c)) { queues[c.mode].push(c.id); send(c, { type: 'waiting', mode: c.mode }); }
}
function partnerInfo(c) {
  return { nick: displayName(c), userId: c.user.id, avatar: c.user.avatar, country: c.user.country, interests: c.prefs.interests, username: c.user.username };
}
function startSession(a, b, { kind, mode }) {
  a.partner = b.id; b.partner = a.id;
  for (const [x, y] of [[a, b], [b, a]]) {
    x.lastPartner = y.user.id; x.extend = false; x.friendAsk = false; x.voiceAsk = false; x.videoAsk = false; x.videoReady = false; x.role = x === a ? 'caller' : 'callee'; x.sessionMode = mode; x.sessionKind = kind;
    const list = (recent.get(x.user.id) || []).filter((r) => r.userId !== y.user.id);
    list.unshift({ userId: y.user.id, nick: displayName(y), avatar: y.user.avatar, ts: Date.now() });
    recent.set(x.user.id, list.slice(0, 20));
  }
  a.sessionStart = b.sessionStart = Date.now();
  db.bumpStat('calls').catch(() => {});
  db.bumpStat(mode === 'voice' ? 'voice' : 'text_chats').catch(() => {});
  const topic = pick(TOPICS);
  const common = kind === 'random' ? shared(a, b) : [];
  const exchange = kind === 'random' && a.prefs.exchange && b.prefs.exchange;
  const seconds = kind === 'random' && mode === 'voice' ? (exchange ? EXCHANGE_SECONDS : ROUND_SECONDS) : 0;
  // the caller's language is spoken first, then the timer switches to the callee's
  const ex = (x) => exchange ? { speak: x.prefs.exchange.speak, learn: x.prefs.exchange.learn, level: x.prefs.exchange.level, first: a.prefs.exchange.speak } : null;
  send(a, { type: 'matched', role: 'caller', partner: partnerInfo(b), topic, common, seconds, mode, kind, exchange: ex(a), partnerLevel: exchange ? b.prefs.exchange.level : null });
  send(b, { type: 'matched', role: 'callee', partner: partnerInfo(a), topic, common, seconds, mode, kind, exchange: ex(b), partnerLevel: exchange ? a.prefs.exchange.level : null });
  console.log(`${kind} ${mode}: ${displayName(a)} <-> ${displayName(b)}`);
  statsSoon();
}
function endSession(c, reason) {
  const p = partnerOf(c);
  c.partner = null;
  if (p && p.partner === c.id) { p.partner = null; send(p, { type: 'partner-left', reason, kind: p.sessionKind }); }
}

// ---------- friends ----------
async function friendsPayload(userId) {
  const rows = await db.friendships(userId);
  const ids = rows.map((f) => (f.a === userId ? f.b : f.a));
  const users = await db.users(ids);
  const byId = Object.fromEntries(users.map((u) => [u.id, u]));
  const list = rows.map((f) => {
    const other = f.a === userId ? f.b : f.a;
    const status = f.status === 'accepted' ? 'accepted' : f.requester === userId ? 'outgoing' : 'incoming';
    return { user: byId[other], status, online: status === 'accepted' && online.has(other) };
  }).filter((x) => x.user);
  return { type: 'friends', list, unread: await db.unreadCounts(userId) };
}
async function pushFriends(userId) { if (online.has(userId)) sendUser(userId, await friendsPayload(userId)); }
async function areFriends(a, b) { const f = await db.getFriendship(a, b); return !!f && f.status === 'accepted'; }

async function requestFriend(c, otherId) {
  if (!otherId || otherId === c.user.id) return;
  if (await db.blockedEither(c.user.id, otherId)) return send(c, { type: 'toast', key: 'cantAdd' });
  const f = await db.getFriendship(c.user.id, otherId);
  if (f && f.status === 'accepted') return send(c, { type: 'toast', key: 'alreadyFriends' });
  if (f && f.status === 'pending' && f.requester !== c.user.id) {
    await db.setFriendship(c.user.id, otherId, 'accepted', f.requester);
    sendUser(otherId, { type: 'friend-accepted', user: c.user });
    send(c, { type: 'friend-accepted', user: (await db.users([otherId]))[0] });
  } else {
    await db.setFriendship(c.user.id, otherId, 'pending', c.user.id);
    sendUser(otherId, { type: 'friend-request', user: c.user });
    send(c, { type: 'toast', key: 'requestSent' });
  }
  await pushFriends(c.user.id); await pushFriends(otherId);
}

// ---------- moderation helpers ----------
function strike(c, category) {
  c.strikes = (c.strikes || 0) + 1;
  send(c, { type: 'moderated', category, strikes: c.strikes });
  if (c.strikes >= 3) {
    c.strikes = 0;
    banUser(c.user.id, 10 * 60 * 1000, 'automatic: 3 messages blocked by moderation');
  }
}

// Automatic action on reports, until a person reviews them on the admin page.
// Each different person who reports counts once; reports of threats or of a minor count twice.
// 3 points in 24 hours = 24-hour ban. 6 points in 7 days = 7-day ban.
async function autoModerate(userId) {
  const now = Date.now();
  const week = await db.reportsAgainst(userId, now - 7 * DAY);
  const score = (rows) => {
    const by = new Map();
    for (const r of rows) {
      if (r.reporter === 'deleted-account') continue;
      const w = r.reason === 'threats' || r.reason === 'underage' ? 2 : 1;
      by.set(r.reporter, Math.max(by.get(r.reporter) || 0, w));
    }
    return [...by.values()].reduce((a, b) => a + b, 0);
  };
  const dayScore = score(week.filter((r) => r.ts >= now - DAY)), weekScore = score(week);
  const left = banMinutesLeft(userId);
  if (weekScore >= 6 && left < 6 * 24 * 60) await banUser(userId, 7 * DAY, `automatic: reported by several people this week (score ${weekScore})`);
  else if (dayScore >= 3 && left < 60) await banUser(userId, DAY, `automatic: reported by several people today (score ${dayScore})`);
}

// ---------- websocket ----------
const GATED = new Set(['find', 'next', 'report', 'chat', 'react', 'dm-send', 'friend-add', 'friend-request', 'call-friend', 'game', 'profile', 'voice-request', 'video-request', 'contact']);
// Talking to anyone needs the current Terms accepted (18+ confirmed). Reporting and contacting us never does.
const NEEDS_TERMS = new Set(['find', 'next', 'chat', 'react', 'dm-send', 'friend-add', 'friend-request', 'call-friend', 'game', 'voice-request', 'video-request']);
// Banned people can still report, contact us, read and delete their data, but not talk to anyone.
const BLOCKED_WHEN_BANNED = new Set(['find', 'next', 'chat', 'react', 'dm-send', 'friend-add', 'friend-request', 'call-friend', 'game', 'voice-request', 'video-request', 'call-answer']);
const CONTACT_TOPICS = new Set(['question', 'idea', 'bug', 'safety', 'other']);

function onConnection(ws, req) {
  const ip = clientIp(req);
  const open = socketsPerIp.get(ip) || 0;
  const isLocal = ip === '127.0.0.1' || ip === '::1'; // your own computer (local testing) isn't limited
  if (!isLocal && open >= MAX_SOCKETS_PER_IP) { ws.close(1008, 'Too many connections'); return; }
  socketsPerIp.set(ip, open + 1);

  const c = {
    id: nextConnId++, ws, ip, nick: nickname(), user: null, verified: false, actions: [],
    mode: 'voice', prefs: { lang: 'any', interests: [], genderPref: 'any', countries: [], exclude: [], similarOnly: false },
    partner: null, lastPartner: null, blocks: new Set(), sessionBlocks: new Set(), strikes: 0,
  };
  clients.set(c.id, c);
  statsSoon();

  ws.on('message', async (raw) => {
    if (raw.length > 1_600_000) return;
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    try { await handle(c, m); } catch (e) { console.log('handler error:', m && m.type, e.message); }
  });

  ws.on('close', async () => {
    const n = (socketsPerIp.get(ip) || 1) - 1;
    if (n <= 0) socketsPerIp.delete(ip); else socketsPerIp.set(ip, n);
    endSession(c, 'left');
    removeFromQueues(c);
    clients.delete(c.id);
    if (c.user) {
      const set = online.get(c.user.id);
      if (set) {
        set.delete(c.id);
        if (!set.size) {
          online.delete(c.user.id);
          db.touch(c.user.id).catch(() => {});
          notifyFriendsPresence(c.user.id, false);
        }
      }
    }
    statsSoon();
  });
}

async function notifyFriendsPresence(userId, isOnline) {
  const rows = await db.friendships(userId);
  for (const f of rows) if (f.status === 'accepted') sendUser(f.a === userId ? f.b : f.a, { type: 'presence', userId, online: isOnline });
}

async function handle(c, m) {
  // --- account ---
  if (m.type === 'auth') {
    let user = m.token ? await db.userByToken(String(m.token).slice(0, 100)) : null;
    let token = null;
    if (!user) {
      const created = await db.createUser({ avatar: pick(AVATARS) });
      user = created.user; token = created.token;
      memberCount++;
      db.bumpStat('new_users').catch(() => {});
    }
    c.user = user;
    db.recordIp(user.id, c.ip).catch(() => {}); // shown only in the admin dashboard
    const ban = await db.getBan(user.id);
    if (ban) bans.set(user.id, ban.until);
    c.blocks = new Set(await db.blocks(user.id));
    if (!online.has(user.id)) { online.set(user.id, new Set()); notifyFriendsPresence(user.id, true); }
    online.get(user.id).add(c.id);
    send(c, { type: 'account', token, user, nick: c.nick, ai: mod.aiEnabled });
    send(c, await friendsPayload(user.id));
    statsSoon();
    return;
  }
  if (!c.user) return;

  if (m.type === 'verify') {
    c.verified = await verifyTurnstile(m.token, c.ip);
    return send(c, { type: 'verified', ok: c.verified });
  }
  if (m.type === 'accept-terms') {
    // The page only sends this after the visitor entered an 18+ birth year and ticked the Terms box.
    if (m.version !== TERMS_VERSION || m.adult !== true) return;
    c.user.termsVersion = TERMS_VERSION; // set before the await so a 'find' right after is allowed
    await db.acceptTerms(c.user.id, TERMS_VERSION);
    for (const id of online.get(c.user.id) || []) { const o = clients.get(id); if (o) o.user.termsVersion = TERMS_VERSION; }
    return send(c, { type: 'terms-ok', version: TERMS_VERSION });
  }
  if (m.type === 'delete-account') {
    if (m.confirm !== 'DELETE') return;
    await deleteAccount(c.user.id);
    return;
  }
  if (BLOCKED_WHEN_BANNED.has(m.type)) {
    const left = banMinutesLeft(c.user.id);
    if (left) return send(c, { type: 'banned', minutes: left });
  }
  if (NEEDS_TERMS.has(m.type) && c.user.termsVersion !== TERMS_VERSION) return send(c, { type: 'need-terms', version: TERMS_VERSION });
  if (GATED.has(m.type)) {
    if (!c.verified) return send(c, { type: 'need-verify' });
    const now = Date.now();
    c.actions = c.actions.filter((t) => now - t < 60000);
    if (c.actions.length >= MAX_ACTIONS_PER_MIN) return send(c, { type: 'toast', key: 'slowDown' });
    c.actions.push(now);
  }
  const p = partnerOf(c);

  switch (m.type) {
    // --- profile ---
    case 'profile': {
      const f = m.fields || {}, out = {};
      if ('username' in f) {
        const u = String(f.username || '').trim();
        if (u && !/^[A-Za-z0-9_]{3,20}$/.test(u)) return send(c, { type: 'profile-error', key: 'badUsername' });
        if (u) { const taken = await db.userByName(u); if (taken && taken.id !== c.user.id) return send(c, { type: 'profile-error', key: 'usernameTaken' }); }
        out.username = u;
      }
      if ('avatar' in f) out.avatar = String(f.avatar || '🙂').slice(0, 8);
      if ('gender' in f && GENDERS.has(f.gender)) out.gender = f.gender;
      if ('country' in f) out.country = isCountry(f.country) ? f.country : '';
      if ('interests' in f && Array.isArray(f.interests)) out.interests = f.interests.filter((x) => INTERESTS.has(x)).slice(0, 8);
      if ('bio' in f) out.bio = mod.quickFilter(String(f.bio || '').slice(0, 140)).text;
      c.user = await db.updateProfile(c.user.id, out);
      send(c, { type: 'profile-saved', user: c.user });
      pushFriendsOfUser(c.user.id);
      break;
    }

    // --- random matching ---
    case 'find': {
      const pr = m.prefs || {};
      c.mode = m.mode === 'text' ? 'text' : 'voice';
      c.prefs = {
        lang: String(pr.lang || 'any').slice(0, 10),
        interests: Array.isArray(pr.interests) ? pr.interests.filter((x) => INTERESTS.has(x)).slice(0, 8) : [],
        genderPref: ['any', 'male', 'female', 'other'].includes(pr.genderPref) ? pr.genderPref : 'any',
        countries: countryList(pr.countries),
        exclude: countryList(pr.exclude),
        similarOnly: !!pr.similarOnly,
        exchange: exchangePrefs(pr.exchange),
      };
      if (c.partner) endSession(c, 'next');
      enqueue(c);
      break;
    }
    case 'next':
      endSession(c, 'next');
      enqueue(c);
      break;
    case 'stop':
      endSession(c, 'left');
      removeFromQueues(c);
      break;

    // --- in-session ---
    case 'signal':
      if (p) send(p, { type: 'signal', data: m.data });
      break;
    case 'chat': {
      if (!p) break;
      const isFriend = c.sessionKind === 'friend';
      const { text } = mod.quickFilter(m.text, { allowContacts: isFriend });
      if (!text.trim()) break;
      const id = msgSeq++, ts = Date.now();
      send(p, { type: 'chat', id, text, ts });
      send(c, { type: 'chat-sent', id, text, ts, local: m.local });
      if (!isFriend) {
        mod.checkText(text).then((v) => {
          if (v.allowed) return;
          send(p, { type: 'retract', id });
          send(c, { type: 'retracted', id, category: v.category });
          strike(c, v.category);
        });
      }
      break;
    }
    case 'typing':
      if (p) send(p, { type: 'typing' });
      break;
    case 'react':
      if (p && REACTIONS.has(m.emoji)) send(p, { type: 'react', emoji: m.emoji });
      break;
    case 'mute':
      if (p) send(p, { type: 'partner-mute', muted: !!m.muted });
      break;
    case 'game': {
      const data = m.data;
      if (p && data && JSON.stringify(data).length < 600) send(p, { type: 'game', data });
      break;
    }
    case 'extend':
      if (!p) break;
      c.extend = true;
      if (p.extend) {
        c.extend = p.extend = false;
        send(c, { type: 'extended', seconds: ROUND_SECONDS });
        send(p, { type: 'extended', seconds: ROUND_SECONDS });
      } else send(p, { type: 'extend-request' });
      break;
    case 'voice-request': // switch a text chat to a voice call (both must agree)
      if (!p || c.sessionMode !== 'text') break;
      c.voiceAsk = true;
      if (p.voiceAsk) {
        c.voiceAsk = p.voiceAsk = false;
        c.sessionMode = p.sessionMode = 'voice';
        c.role = 'caller'; p.role = 'callee';
        send(c, { type: 'voice-start', role: 'caller' });
        send(p, { type: 'voice-start', role: 'callee' });
      } else send(p, { type: 'voice-request' });
      break;
    // --- video (test): both people must agree, and either can turn it off at any time ---
    case 'video-request':
      if (!p || c.sessionMode !== 'voice') break;
      c.videoAsk = true;
      if (p.videoAsk) {
        c.videoAsk = p.videoAsk = false; c.videoReady = p.videoReady = false;
        send(c, { type: 'video-start' }); send(p, { type: 'video-start' });
        db.bumpStat('video').catch(() => {});
      } else send(p, { type: 'video-request' });
      break;
    case 'video-ready': // camera is on; once both are ready the caller renegotiates the call
      if (!p) break;
      c.videoReady = true;
      if (p.videoReady) {
        c.videoReady = p.videoReady = false;
        send(c.role === 'caller' ? c : p, { type: 'video-offer' });
      }
      break;
    case 'video-stop':
      c.videoAsk = c.videoReady = false;
      if (p) { p.videoAsk = p.videoReady = false; send(p, { type: 'video-stop' }); }
      break;
    case 'friend-request':      if (p) await requestFriend(c, p.user.id);
      break;
    case 'report': {
      const target = p ? p.user.id : String(m.userId || '');
      if (!target || target === c.user.id) break;
      // You can only report someone you actually talked to: your current partner, someone from your
      // recent chats, or a friend. This stops people mass-reporting random accounts to get them banned.
      if (!p) {
        const met = (recent.get(c.user.id) || []).some((r) => r.userId === target) || (await areFriends(c.user.id, target));
        if (!met) return send(c, { type: 'toast', key: 'userNotFound' });
      }
      const reason = REPORT_REASONS.has(m.reason) ? m.reason : 'other';
      const details = String(m.details || '').trim().slice(0, 500);
      const context = String(m.context || '').slice(0, 2000);
      c.sessionBlocks.add(target);
      await db.addReport({ reporter: c.user.id, reported: target, reason, context: details ? `Reporter's note: ${details}\n---\n${context}` : context });
      console.log(`REPORT: ${displayName(c)} reported ${target} (${reason})`);
      db.bumpStat('reports').catch(() => {});
      if (m.block) { await db.block(c.user.id, target); c.blocks.add(target); }
      if (p && p.user.id === target) { endSession(c, 'next'); if (c.sessionKind === 'random') enqueue(c); }
      send(c, { type: 'toast', key: 'reported' });
      if (reason === 'selfharm' || reason === 'threats') send(c, { type: 'safety-help', reason });
      await autoModerate(target);
      break;
    }

    // --- contact form ---
    case 'contact': {
      const now = Date.now();
      if (c.lastContact && now - c.lastContact < 30000) return send(c, { type: 'toast', key: 'slowDown' });
      const message = String(m.message || '').trim().slice(0, 2000);
      if (message.length < 5) break;
      const email = String(m.email || '').trim().slice(0, 120);
      c.lastContact = now;
      await db.addContact({
        userId: c.user.id, name: String(m.name || '').trim().slice(0, 60),
        email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email : '',
        topic: CONTACT_TOPICS.has(m.topic) ? m.topic : 'other', message,
      });
      console.log(`CONTACT (${m.topic}) from ${displayName(c)}: ${message.slice(0, 80)}`);
      send(c, { type: 'contact-ok' });
      break;
    }

    // --- friends ---
    case 'friend-add': {
      let target = null;
      if (m.username) target = await db.userByName(String(m.username).trim());
      else if (m.userId) target = (await db.users([String(m.userId)]))[0];
      if (!target) return send(c, { type: 'toast', key: 'userNotFound' });
      await requestFriend(c, target.id);
      break;
    }
    case 'friend-respond': {
      const other = String(m.userId || '');
      const f = await db.getFriendship(c.user.id, other);
      if (!f || f.status !== 'pending' || f.requester === c.user.id) break;
      if (m.accept) {
        await db.setFriendship(c.user.id, other, 'accepted', f.requester);
        sendUser(other, { type: 'friend-accepted', user: c.user });
      } else await db.removeFriendship(c.user.id, other);
      await pushFriends(c.user.id); await pushFriends(other);
      break;
    }
    case 'friend-remove': {
      const other = String(m.userId || '');
      await db.removeFriendship(c.user.id, other);
      await pushFriends(c.user.id); await pushFriends(other);
      break;
    }
    case 'block': {
      const other = String(m.userId || '');
      if (!other || other === c.user.id) break;
      await db.block(c.user.id, other);
      await db.removeFriendship(c.user.id, other);
      for (const id of online.get(c.user.id) || []) clients.get(id).blocks.add(other);
      if (p && p.user.id === other) { endSession(c, 'next'); }
      await pushFriends(c.user.id); await pushFriends(other);
      send(c, { type: 'blocks', list: await db.users([...c.blocks]) });
      send(c, { type: 'toast', key: 'blocked' });
      break;
    }
    case 'unblock': {
      const other = String(m.userId || '');
      await db.unblock(c.user.id, other);
      for (const id of online.get(c.user.id) || []) clients.get(id).blocks.delete(other);
      send(c, { type: 'blocks', list: await db.users([...c.blocks]) });
      break;
    }
    case 'blocks':
      send(c, { type: 'blocks', list: await db.users([...c.blocks]) });
      break;
    case 'recent':
      send(c, { type: 'recent', list: recent.get(c.user.id) || [] });
      break;

    // --- private messages (friends only) ---
    case 'dm-send': {
      const to = String(m.to || '');
      if (!(await areFriends(c.user.id, to))) return send(c, { type: 'toast', key: 'friendsOnly' });
      let text = m.text ? mod.quickFilter(m.text, { allowContacts: true }).text : '';
      let image = '';
      if (m.image) {
        // the WHOLE string must be base64 image data — nothing extra may be hidden after it
        if (typeof m.image !== 'string' || m.image.length > 1_400_000 || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(m.image)) {
          return send(c, { type: 'toast', key: 'imageTooBig' });
        }
        const v = await mod.checkImage(m.image);
        if (!v.allowed) return send(c, { type: 'toast', key: 'imageBlocked' });
        image = m.image;
      }
      if (!text.trim() && !image) break;
      const row = await db.addMessage({ sender: c.user.id, recipient: to, text, image });
      const out = { type: 'dm', message: row };
      sendUser(to, out); sendUser(c.user.id, out);
      if (text) {
        mod.checkText(text).then(async (v) => {
          if (v.allowed) return;
          await db.hideMessage(row.id);
          const r = { type: 'dm-removed', id: row.id, with: to };
          sendUser(to, { ...r, with: c.user.id }); sendUser(c.user.id, r);
        });
      }
      break;
    }
    case 'dm-history': {
      const other = String(m.with || '');
      if (!(await areFriends(c.user.id, other))) break;
      const list = await db.conversation(c.user.id, other, 50, Number(m.before) || undefined);
      send(c, { type: 'dm-history', with: other, list, more: list.length === 50 });
      break;
    }
    case 'dm-read':
      await db.markRead(c.user.id, String(m.with || ''));
      break;
    case 'dm-typing':
      if (await areFriends(c.user.id, String(m.to || ''))) sendUser(String(m.to), { type: 'dm-typing', from: c.user.id });
      break;

    // --- direct friend calls ---
    case 'call-friend': {
      const to = String(m.userId || '');
      if (!(await areFriends(c.user.id, to))) return send(c, { type: 'toast', key: 'friendsOnly' });
      if (!online.has(to)) return send(c, { type: 'toast', key: 'friendOffline' });
      const callId = callSeq++;
      const timer = setTimeout(() => {
        calls.delete(callId);
        send(c, { type: 'call-ended', callId, reason: 'no-answer' });
        sendUser(to, { type: 'call-ended', callId, reason: 'missed', from: c.user });
      }, 30000);
      calls.set(callId, { from: c.id, toUser: to, timer, mode: m.mode === 'text' ? 'text' : 'voice' });
      sendUser(to, { type: 'incoming-call', callId, from: c.user, mode: m.mode === 'text' ? 'text' : 'voice' });
      send(c, { type: 'calling', callId, to });
      break;
    }
    case 'call-answer': {
      const call = calls.get(Number(m.callId));
      if (!call || call.toUser !== c.user.id) break;
      clearTimeout(call.timer);
      calls.delete(Number(m.callId));
      const caller = clients.get(call.from);
      for (const id of online.get(c.user.id) || []) if (id !== c.id) send(clients.get(id), { type: 'call-ended', callId: m.callId, reason: 'answered-elsewhere' });
      if (!caller) return send(c, { type: 'call-ended', callId: m.callId, reason: 'cancelled' });
      if (!m.accept) return send(caller, { type: 'call-ended', callId: m.callId, reason: 'declined' });
      for (const x of [c, caller]) { endSession(x, 'left'); removeFromQueues(x); }
      startSession(caller, c, { kind: 'friend', mode: call.mode });
      break;
    }
    case 'call-cancel': {
      const call = calls.get(Number(m.callId));
      if (!call || call.from !== c.id) break;
      clearTimeout(call.timer); calls.delete(Number(m.callId));
      sendUser(call.toUser, { type: 'call-ended', callId: m.callId, reason: 'cancelled', from: c.user });
      break;
    }
  }
  if (['find', 'next', 'stop'].includes(m.type)) statsSoon();
}

async function pushFriendsOfUser(userId) {
  const rows = await db.friendships(userId);
  for (const f of rows) pushFriends(f.a === userId ? f.b : f.a);
}

// ---------- start ----------
const server = http.createServer(serveStatic);
const servers = [server];
let httpsServer = null;
if (fs.existsSync(CERT_FILE)) {
  httpsServer = https.createServer({ pfx: fs.readFileSync(CERT_FILE), passphrase: process.env.CERT_PASS || 'strangers-dev' }, serveStatic);
  servers.push(httpsServer);
}
for (const s of servers) new WebSocketServer({ server: s, maxPayload: 1_700_000 }).on('connection', onConnection);

(async () => {
  try {
    await db.init();
    memberCount = await db.countUsers();
    for (const b of await db.listBans()) bans.set(b.user_id, b.until);
    // retention: reports and contact messages older than 12 months are deleted (checked daily)
    const purge = () => db.purgeOld(Date.now() - 365 * DAY).catch((e) => console.error('purge failed:', e.message));
    purge(); setInterval(purge, DAY).unref();
  } catch (e) {
    console.error('Database failed to start:', e.message);
    process.exit(1);
  }
  server.listen(PORT, () => {
    console.log(`Strangers on Air running at http://localhost:${PORT}`);
    console.log(`Storage: ${db.kind === 'postgres' ? 'Postgres database' : 'local file data/db.json (set DATABASE_URL for a real database)'} · ${memberCount} members`);
    console.log(`AI moderation: ${mod.aiEnabled ? `on (${mod.MODEL})` : 'off — set ANTHROPIC_API_KEY to turn it on (word filter is always on)'}`);
    console.log(TURNSTILE_SECRET === TEST_SECRET ? 'Cloudflare Turnstile: TEST keys (everyone passes).' : 'Cloudflare Turnstile: real keys active.');
    console.log(ADMIN_ON ? 'Admin page: on (/admin.html)' : 'Admin page: off — set ADMIN_KEY (24+ characters) to review reports');
    console.log(TURN_URL ? 'Calls: relayed through TURN (IP addresses hidden from strangers)' : 'Calls: direct (set TURN_URL so strangers cannot see each other\'s IP address)');
  });
  if (httpsServer) {
    httpsServer.listen(HTTPS_PORT, () => {
      const nets = require('os').networkInterfaces();
      const ips = Object.values(nets).flat().filter((n) => n.family === 'IPv4' && !n.internal).map((n) => n.address);
      for (const ip of ips) console.log(`On your phone (same Wi-Fi): https://${ip}:${HTTPS_PORT}`);
    });
  }
})();
