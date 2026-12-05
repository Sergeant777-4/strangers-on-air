// Storage for accounts, friends, private messages, blocks and reports.
// Uses Postgres when DATABASE_URL is set (e.g. a free Neon database), otherwise a
// local JSON file (data/db.json) — fine on a laptop, but Render's free server
// forgets that file on every restart, so set DATABASE_URL there.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const newId = () => crypto.randomBytes(9).toString('base64url');
const newToken = () => crypto.randomBytes(24).toString('base64url');
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const pair = (a, b) => (a < b ? [a, b] : [b, a]);

const PROFILE_FIELDS = ['username', 'avatar', 'gender', 'country', 'interests', 'bio'];
// Daily counters for the admin dashboard (one row per UTC day).
const STAT_FIELDS = ['calls', 'voice', 'text_chats', 'reports', 'bans', 'new_users'];
const today = () => new Date().toISOString().slice(0, 10);
const emptyDay = (day) => ({ day, calls: 0, voice: 0, text_chats: 0, reports: 0, bans: 0, new_users: 0, peak_online: 0 });
const REPORT_STATUSES = ['open', 'handled', 'dismissed'];
// Fuller account details, for the admin dashboard only (never sent to other users).
const adminUser = (u) => u && { ...publicUser(u), createdAt: Number(u.created_at) || 0, termsAt: Number(u.terms_at) || 0 };

function publicUser(u) {
  if (!u) return null;
  return {
    id: u.id, username: u.username || '', avatar: u.avatar || '🙂', gender: u.gender || '',
    country: u.country || '', interests: u.interests || [], bio: u.bio || '', lastSeen: u.last_seen || 0,
    termsVersion: u.terms_version || '',
  };
}

// ---------------- JSON file store ----------------
function jsonStore(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let d = { users: [], friends: [], messages: [], blocks: [], reports: [], contacts: [], bans: [], stats: {}, seq: 1 };
  try { d = { ...d, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch {}
  let dirty = false;
  const save = () => { dirty = true; };
  setInterval(() => {
    if (!dirty) return;
    dirty = false;
    fs.writeFile(file + '.tmp', JSON.stringify(d), (err) => { if (!err) fs.rename(file + '.tmp', file, () => {}); });
  }, 1500).unref();

  const byId = (id) => d.users.find((u) => u.id === id);
  return {
    kind: 'file',
    async init() {},
    async createUser(defaults) {
      const token = newToken();
      const u = { id: newId(), token_hash: hash(token), created_at: Date.now(), last_seen: Date.now(), interests: [], ...defaults };
      d.users.push(u); save();
      return { user: publicUser(u), token };
    },
    async userByToken(token) { const h = hash(token); return publicUser(d.users.find((u) => u.token_hash === h)); },
    async users(ids) { return ids.map((id) => publicUser(byId(id))).filter(Boolean); },
    async userByName(name) {
      const n = String(name).toLowerCase();
      return publicUser(d.users.find((u) => (u.username || '').toLowerCase() === n));
    },
    async updateProfile(id, fields) {
      const u = byId(id); if (!u) return null;
      for (const k of PROFILE_FIELDS) if (k in fields) u[k] = fields[k];
      save(); return publicUser(u);
    },
    async touch(id) { const u = byId(id); if (u) { u.last_seen = Date.now(); save(); } },
    async countUsers() { return d.users.length; },

    async getFriendship(a, b) { const [x, y] = pair(a, b); return d.friends.find((f) => f.a === x && f.b === y) || null; },
    async setFriendship(a, b, status, requester) {
      const [x, y] = pair(a, b);
      let f = d.friends.find((r) => r.a === x && r.b === y);
      if (!f) { f = { a: x, b: y, created_at: Date.now() }; d.friends.push(f); }
      f.status = status; f.requester = requester; save(); return f;
    },
    async removeFriendship(a, b) { const [x, y] = pair(a, b); d.friends = d.friends.filter((f) => !(f.a === x && f.b === y)); save(); },
    async friendships(id) { return d.friends.filter((f) => f.a === id || f.b === id); },

    async addMessage(m) { const row = { id: d.seq++, ts: Date.now(), ...m }; d.messages.push(row); if (d.messages.length > 50000) d.messages.splice(0, 5000); save(); return row; },
    async conversation(a, b, limit = 50, before = Infinity) {
      return d.messages.filter((m) => ((m.sender === a && m.recipient === b) || (m.sender === b && m.recipient === a)) && m.id < before)
        .slice(-limit);
    },
    async markRead(reader, other) {
      for (const m of d.messages) if (m.recipient === reader && m.sender === other && !m.read) m.read = true;
      save();
    },
    async unreadCounts(id) {
      const out = {};
      for (const m of d.messages) if (m.recipient === id && !m.read) out[m.sender] = (out[m.sender] || 0) + 1;
      return out;
    },
    async hideMessage(id) { const m = d.messages.find((x) => x.id === id); if (m) { m.text = ''; m.image = ''; m.removed = true; save(); } },

    async block(a, b) { if (!d.blocks.some((x) => x.blocker === a && x.blocked === b)) d.blocks.push({ blocker: a, blocked: b }); save(); },
    async unblock(a, b) { d.blocks = d.blocks.filter((x) => !(x.blocker === a && x.blocked === b)); save(); },
    async blocks(id) { return d.blocks.filter((x) => x.blocker === id).map((x) => x.blocked); },
    async blockedEither(a, b) { return d.blocks.some((x) => (x.blocker === a && x.blocked === b) || (x.blocker === b && x.blocked === a)); },

    async addReport(r) { d.reports.push({ id: d.seq++, ts: Date.now(), ...r }); save(); },
    async addContact(c) { (d.contacts = d.contacts || []).push({ id: d.seq++, ts: Date.now(), ...c }); save(); },

    // --- safety & legal ---
    async acceptTerms(id, version) { const u = byId(id); if (u) { u.terms_version = version; u.terms_at = Date.now(); save(); } },
    async reportsAgainst(id, since) { return d.reports.filter((r) => r.reported === id && r.ts >= since); },
    async listReports(limit = 200) { return d.reports.slice(-limit).reverse(); },
    async listContacts(limit = 100) { return (d.contacts || []).slice(-limit).reverse(); },
    async setBan(userId, until, reason) {
      d.bans = (d.bans || []).filter((b) => b.user_id !== userId);
      if (until > Date.now()) d.bans.push({ user_id: userId, until, reason, ts: Date.now() });
      save();
    },
    async getBan(userId) { const b = (d.bans || []).find((x) => x.user_id === userId && x.until > Date.now()); return b || null; },
    async listBans() { return (d.bans || []).filter((b) => b.until > Date.now()); },
    // "Delete my account": removes the account, friends, private messages and blocks.
    // Reports made ABOUT this person are kept (safety records); reports they made lose their name.
    async deleteUser(id) {
      d.users = d.users.filter((u) => u.id !== id);
      d.friends = d.friends.filter((f) => f.a !== id && f.b !== id);
      d.messages = d.messages.filter((m) => m.sender !== id && m.recipient !== id);
      d.blocks = d.blocks.filter((b) => b.blocker !== id && b.blocked !== id);
      for (const r of d.reports) if (r.reporter === id) r.reporter = 'deleted-account';
      d.contacts = (d.contacts || []).filter((c) => c.userId !== id);
      d.ips = (d.ips || []).filter((x) => x.user_id !== id);
      save();
    },
    // --- admin dashboard ---
    async bumpStat(field, n = 1) {
      if (!STAT_FIELDS.includes(field)) return;
      const k = today(); d.stats = d.stats || {};
      const row = d.stats[k] || (d.stats[k] = emptyDay(k)); row[field] += n; save();
    },
    async setPeak(n) {
      const k = today(); d.stats = d.stats || {};
      const row = d.stats[k] || (d.stats[k] = emptyDay(k));
      if (n > row.peak_online) { row.peak_online = n; save(); }
    },
    async statsSince(fromDay) { return Object.values(d.stats || {}).filter((r) => r.day >= fromDay).sort((a, b) => (a.day < b.day ? -1 : 1)); },
    async setReportStatus(id, status) {
      if (!REPORT_STATUSES.includes(status)) return;
      const r = d.reports.find((x) => x.id === id); if (r) { r.status = status; r.handled_at = Date.now(); save(); }
    },
    async adminUser(id) { return adminUser(byId(id)); },
    // Newest-active accounts first, optionally filtered by username or ID.
    async listUsers(search = '', limit = 100) {
      const s = String(search).toLowerCase();
      return d.users.filter((u) => !s || (u.username || '').toLowerCase().includes(s) || u.id.toLowerCase().includes(s))
        .sort((a, b) => (b.last_seen || 0) - (a.last_seen || 0)).slice(0, limit).map(adminUser);
    },
    async reportsAbout(id) { return d.reports.filter((r) => r.reported === id).reverse(); },
    async reportsMadeCount(id) { return d.reports.filter((r) => r.reporter === id).length; },
    async newUsersSince(ts) { return d.users.filter((u) => (u.created_at || 0) >= ts).length; },
    // IP addresses each account connected from (admin only; kept 12 months, removed with the account).
    async recordIp(userId, ip) {
      if (!ip) return; d.ips = d.ips || [];
      const row = d.ips.find((x) => x.user_id === userId && x.ip === ip);
      if (row) row.last = Date.now(); else d.ips.push({ user_id: userId, ip, first: Date.now(), last: Date.now() });
      save();
    },
    async ipsOf(userId) { return (d.ips || []).filter((x) => x.user_id === userId).sort((a, b) => b.last - a.last).slice(0, 50); },
    async usersOnIp(ip) { return [...new Set((d.ips || []).filter((x) => x.ip === ip).sort((a, b) => b.last - a.last).map((x) => x.user_id))].slice(0, 100); },
    async lastIps(ids) {
      const out = {};
      for (const x of d.ips || []) if (ids.includes(x.user_id) && (!out[x.user_id] || x.last > out[x.user_id].last)) out[x.user_id] = x;
      return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, v.ip]));
    },

    // Retention: reports, contact messages and IP records are kept for 12 months.
    async purgeOld(before) {
      d.ips = (d.ips || []).filter((x) => x.last >= before);
      d.reports = d.reports.filter((r) => r.ts >= before);
      d.contacts = (d.contacts || []).filter((c) => c.ts >= before);
      d.bans = (d.bans || []).filter((b) => b.until > Date.now());
      save();
    },
  };
}

// ---------------- Postgres store ----------------
function pgStore(url) {
  const { Pool } = require('pg');
  const pool = new Pool({ connectionString: url, ssl: /localhost|127\.0\.0\.1/.test(url) ? false : { rejectUnauthorized: false }, max: 5 });
  const q = (text, params) => pool.query(text, params);
  const rowUser = (r) => r && publicUser({ ...r, interests: r.interests || [] });
  return {
    kind: 'postgres',
    async init() {
      await q(`
        create table if not exists users (
          id text primary key, token_hash text unique not null, username text, avatar text, gender text,
          country text, interests jsonb default '[]', bio text, created_at bigint, last_seen bigint);
        create unique index if not exists users_username_lower on users (lower(username)) where username is not null and username <> '';
        create table if not exists friends (a text, b text, status text, requester text, created_at bigint, primary key (a, b));
        create table if not exists messages (id bigserial primary key, sender text, recipient text, text text, image text,
          ts bigint, read boolean default false, removed boolean default false);
        create index if not exists messages_pair on messages (sender, recipient, id);
        create table if not exists blocks (blocker text, blocked text, primary key (blocker, blocked));
        create table if not exists reports (id bigserial primary key, reporter text, reported text, reason text, context text, ts bigint);
        create table if not exists contacts (id bigserial primary key, user_id text, name text, email text, topic text, message text, ts bigint);
        alter table users add column if not exists terms_version text;
        alter table users add column if not exists terms_at bigint;
        create table if not exists bans (user_id text primary key, until bigint, reason text, ts bigint);
        create index if not exists reports_reported on reports (reported, ts);
        alter table reports add column if not exists status text default 'open';
        alter table reports add column if not exists handled_at bigint;
        create table if not exists daily_stats (day text primary key, calls int default 0, voice int default 0, text_chats int default 0,
          reports int default 0, bans int default 0, new_users int default 0, peak_online int default 0);
        create table if not exists user_ips (user_id text, ip text, first bigint, last bigint, primary key (user_id, ip));
        create index if not exists user_ips_ip on user_ips (ip);
      `);
    },
    async createUser(defaults) {
      const token = newToken(), id = newId(), now = Date.now();
      const r = await q(`insert into users (id, token_hash, username, avatar, gender, country, interests, bio, created_at, last_seen)
        values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$9) returning *`,
        [id, hash(token), defaults.username || null, defaults.avatar || null, defaults.gender || null, defaults.country || null,
          JSON.stringify(defaults.interests || []), defaults.bio || null, now]);
      return { user: rowUser(r.rows[0]), token };
    },
    async userByToken(token) { const r = await q('select * from users where token_hash=$1', [hash(token)]); return rowUser(r.rows[0]); },
    async users(ids) { if (!ids.length) return []; const r = await q('select * from users where id = any($1)', [ids]); return r.rows.map(rowUser); },
    async userByName(name) { const r = await q('select * from users where lower(username)=lower($1)', [name]); return rowUser(r.rows[0]); },
    async updateProfile(id, fields) {
      const sets = [], vals = [];
      for (const k of PROFILE_FIELDS) if (k in fields) { vals.push(k === 'interests' ? JSON.stringify(fields[k]) : fields[k]); sets.push(`${k}=$${vals.length}`); }
      if (!sets.length) return (await this.users([id]))[0];
      vals.push(id);
      const r = await q(`update users set ${sets.join(',')} where id=$${vals.length} returning *`, vals);
      return rowUser(r.rows[0]);
    },
    async touch(id) { await q('update users set last_seen=$1 where id=$2', [Date.now(), id]); },
    async countUsers() { const r = await q('select count(*)::int as n from users'); return r.rows[0].n; },

    async getFriendship(a, b) { const [x, y] = pair(a, b); const r = await q('select * from friends where a=$1 and b=$2', [x, y]); return r.rows[0] || null; },
    async setFriendship(a, b, status, requester) {
      const [x, y] = pair(a, b);
      const r = await q(`insert into friends (a,b,status,requester,created_at) values ($1,$2,$3,$4,$5)
        on conflict (a,b) do update set status=excluded.status, requester=excluded.requester returning *`, [x, y, status, requester, Date.now()]);
      return r.rows[0];
    },
    async removeFriendship(a, b) { const [x, y] = pair(a, b); await q('delete from friends where a=$1 and b=$2', [x, y]); },
    async friendships(id) { const r = await q('select * from friends where a=$1 or b=$1', [id]); return r.rows; },

    async addMessage(m) {
      const r = await q('insert into messages (sender, recipient, text, image, ts) values ($1,$2,$3,$4,$5) returning *',
        [m.sender, m.recipient, m.text || '', m.image || '', Date.now()]);
      return { ...r.rows[0], id: Number(r.rows[0].id), ts: Number(r.rows[0].ts) };
    },
    async conversation(a, b, limit = 50, before = Number.MAX_SAFE_INTEGER) {
      const r = await q(`select * from (select * from messages where ((sender=$1 and recipient=$2) or (sender=$2 and recipient=$1)) and id < $3
        order by id desc limit $4) t order by id asc`, [a, b, before, limit]);
      return r.rows.map((m) => ({ ...m, id: Number(m.id), ts: Number(m.ts) }));
    },
    async markRead(reader, other) { await q('update messages set read=true where recipient=$1 and sender=$2 and not read', [reader, other]); },
    async unreadCounts(id) {
      const r = await q('select sender, count(*)::int as n from messages where recipient=$1 and not read group by sender', [id]);
      return Object.fromEntries(r.rows.map((x) => [x.sender, x.n]));
    },
    async hideMessage(id) { await q("update messages set text='', image='', removed=true where id=$1", [id]); },

    async block(a, b) { await q('insert into blocks values ($1,$2) on conflict do nothing', [a, b]); },
    async unblock(a, b) { await q('delete from blocks where blocker=$1 and blocked=$2', [a, b]); },
    async blocks(id) { const r = await q('select blocked from blocks where blocker=$1', [id]); return r.rows.map((x) => x.blocked); },
    async blockedEither(a, b) {
      const r = await q('select 1 from blocks where (blocker=$1 and blocked=$2) or (blocker=$2 and blocked=$1) limit 1', [a, b]);
      return r.rowCount > 0;
    },

    async addReport(r) { await q('insert into reports (reporter, reported, reason, context, ts) values ($1,$2,$3,$4,$5)', [r.reporter, r.reported, r.reason, r.context, Date.now()]); },
    async addContact(c) { await q('insert into contacts (user_id, name, email, topic, message, ts) values ($1,$2,$3,$4,$5,$6)', [c.userId, c.name, c.email, c.topic, c.message, Date.now()]); },

    // --- safety & legal ---
    async acceptTerms(id, version) { await q('update users set terms_version=$1, terms_at=$2 where id=$3', [version, Date.now(), id]); },
    async reportsAgainst(id, since) {
      const r = await q('select reporter, reason, ts from reports where reported=$1 and ts >= $2', [id, since]);
      return r.rows.map((x) => ({ ...x, ts: Number(x.ts) }));
    },
    async listReports(limit = 200) {
      const r = await q('select * from reports order by id desc limit $1', [limit]);
      return r.rows.map((x) => ({ ...x, id: Number(x.id), ts: Number(x.ts) }));
    },
    async listContacts(limit = 100) {
      const r = await q('select * from contacts order by id desc limit $1', [limit]);
      return r.rows.map((x) => ({ ...x, id: Number(x.id), ts: Number(x.ts), userId: x.user_id }));
    },
    async setBan(userId, until, reason) {
      if (until > Date.now()) await q(`insert into bans (user_id, until, reason, ts) values ($1,$2,$3,$4)
        on conflict (user_id) do update set until=excluded.until, reason=excluded.reason, ts=excluded.ts`, [userId, until, reason, Date.now()]);
      else await q('delete from bans where user_id=$1', [userId]);
    },
    async getBan(userId) {
      const r = await q('select * from bans where user_id=$1 and until > $2', [userId, Date.now()]);
      return r.rows[0] ? { ...r.rows[0], until: Number(r.rows[0].until) } : null;
    },
    async listBans() {
      const r = await q('select * from bans where until > $1 order by until desc', [Date.now()]);
      return r.rows.map((x) => ({ ...x, until: Number(x.until), ts: Number(x.ts) }));
    },
    async deleteUser(id) {
      await q('delete from friends where a=$1 or b=$1', [id]);
      await q('delete from messages where sender=$1 or recipient=$1', [id]);
      await q('delete from blocks where blocker=$1 or blocked=$1', [id]);
      await q("update reports set reporter='deleted-account' where reporter=$1", [id]);
      await q('delete from contacts where user_id=$1', [id]);
      await q('delete from user_ips where user_id=$1', [id]);
      await q('delete from users where id=$1', [id]);
    },
    // --- admin dashboard ---
    async bumpStat(field, n = 1) {
      if (!STAT_FIELDS.includes(field)) return; // field names come only from this fixed list
      await q(`insert into daily_stats (day, ${field}) values ($1, $2)
        on conflict (day) do update set ${field} = daily_stats.${field} + excluded.${field}`, [today(), n]);
    },
    async setPeak(n) {
      await q(`insert into daily_stats (day, peak_online) values ($1, $2)
        on conflict (day) do update set peak_online = greatest(daily_stats.peak_online, excluded.peak_online)`, [today(), n]);
    },
    async statsSince(fromDay) { const r = await q('select * from daily_stats where day >= $1 order by day', [fromDay]); return r.rows; },
    async setReportStatus(id, status) {
      if (!REPORT_STATUSES.includes(status)) return;
      await q('update reports set status=$1, handled_at=$2 where id=$3', [status, Date.now(), id]);
    },
    async adminUser(id) { const r = await q('select * from users where id=$1', [id]); return r.rows[0] ? adminUser({ ...r.rows[0], interests: r.rows[0].interests || [] }) : null; },
    async listUsers(search = '', limit = 100) {
      const s = '%' + String(search).replace(/[%_\\]/g, (c) => '\\' + c) + '%';
      const r = await q(`select * from users where ($1 = '%%' or username ilike $1 or id ilike $1) order by last_seen desc nulls last limit $2`, [s, limit]);
      return r.rows.map((x) => adminUser({ ...x, interests: x.interests || [] }));
    },
    async reportsAbout(id) {
      const r = await q('select * from reports where reported=$1 order by id desc limit 100', [id]);
      return r.rows.map((x) => ({ ...x, id: Number(x.id), ts: Number(x.ts) }));
    },
    async reportsMadeCount(id) { const r = await q('select count(*)::int as n from reports where reporter=$1', [id]); return r.rows[0].n; },
    async newUsersSince(ts) { const r = await q('select count(*)::int as n from users where created_at >= $1', [ts]); return r.rows[0].n; },
    async recordIp(userId, ip) {
      if (!ip) return; const now = Date.now();
      await q(`insert into user_ips (user_id, ip, first, last) values ($1,$2,$3,$3)
        on conflict (user_id, ip) do update set last=excluded.last`, [userId, ip, now]);
    },
    async ipsOf(userId) {
      const r = await q('select ip, first, last from user_ips where user_id=$1 order by last desc limit 50', [userId]);
      return r.rows.map((x) => ({ ip: x.ip, first: Number(x.first), last: Number(x.last) }));
    },
    async usersOnIp(ip) { const r = await q('select user_id from user_ips where ip=$1 order by last desc limit 100', [ip]); return r.rows.map((x) => x.user_id); },
    async lastIps(ids) {
      if (!ids.length) return {};
      const r = await q('select distinct on (user_id) user_id, ip from user_ips where user_id = any($1) order by user_id, last desc', [ids]);
      return Object.fromEntries(r.rows.map((x) => [x.user_id, x.ip]));
    },

    async purgeOld(before) {
      await q('delete from user_ips where last < $1', [before]);
      await q('delete from reports where ts < $1', [before]);
      await q('delete from contacts where ts < $1', [before]);
      await q('delete from bans where until <= $1', [Date.now()]);
    },
  };
}

function createStore({ databaseUrl, dataFile }) {
  return databaseUrl ? pgStore(databaseUrl) : jsonStore(dataFile);
}

module.exports = { createStore, publicUser };
