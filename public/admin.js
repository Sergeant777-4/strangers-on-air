// Strangers on Air — admin control center.
// Every number and row here comes from the live server. Text people wrote is inserted with textContent only.
const $ = (id) => document.getElementById(id);
let key = sessionStorage.getItem('soa-admin-key') || '';
let page = 'dashboard', liveTimer = null, live = null, ov = null, statsRows = [], rangeDays = 30, actDays = 7;

// ---------- small helpers ----------
function el(tag, text, cls) { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; }
function btn(text, onClick, cls = 'action') { const b = el('button', text, cls); b.type = 'button'; b.addEventListener('click', onClick); return b; }
function badge(text, color) { return el('span', text, 'badge ' + color); }
const when = (ts) => (ts ? new Date(Number(ts)).toLocaleString(undefined, { month: 'short', day: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—');
const day = (ts) => (ts ? new Date(Number(ts)).toLocaleDateString(undefined, { month: 'short', day: '2-digit', year: 'numeric' }) : '—');
function ago(ts) {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - Number(ts)) / 1000));
  if (s < 60) return 'just now'; if (s < 3600) return Math.floor(s / 60) + ' min ago';
  if (s < 86400) return Math.floor(s / 3600) + ' hour' + (s < 7200 ? '' : 's') + ' ago';
  if (s < 172800) return 'Yesterday'; return day(ts);
}
const clock = (ts) => { const s = Math.max(0, Math.round((Date.now() - Number(ts)) / 1000)); return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); };
const uptime = (sec) => (sec < 3600 ? Math.floor(sec / 60) + ' min' : sec < 86400 ? Math.floor(sec / 3600) + ' h ' + Math.floor((sec % 3600) / 60) + ' min' : Math.floor(sec / 86400) + ' days');
function emptyRow(tbody, cols, text) { const tr = el('tr'); const td = el('td', text, 'empty'); td.colSpan = cols; tr.append(td); tbody.append(tr); }
const isIp = (q) => /^[0-9a-f:.]+$/i.test(q) && (q.includes('.') || q.includes(':')) && q.length >= 3;
const URGENT = new Set(['threats', 'underage', 'selfharm']);
const REASONS = { harassment: 'Harassment', threats: 'Threats', sexual: 'Sexual content', underage: 'Underage user', personal: 'Personal info', selfharm: 'Self-harm', spam: 'Spam / links', other: 'Other' };

let toastT;
function toast(s) { const t = $('toast'); t.textContent = s; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2800); }

// Modal: title, body nodes, buttons [{label, cls, fn}] — fn returning false keeps it open.
function modal(title, body, actions) {
  $('modalTitle').textContent = title;
  $('modalBody').replaceChildren(...[].concat(body).filter(Boolean).map((b) => (typeof b === 'string' ? el('p', b) : b)));
  $('modalActions').replaceChildren(...actions.map((a) => btn(a.label, async () => {
    let keep; try { keep = await a.fn(); } catch (e) { toast(e.message); }
    if (keep !== false) closeModal();
  }, 'btn ' + (a.cls || 'line'))));
  $('modal').classList.add('show');
  const first = $('modalBody').querySelector('input') || $('modalActions').lastChild; if (first) first.focus();
}
function closeModal() { $('modal').classList.remove('show'); }
$('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(); });
function ask(title, text, label, cls = 'danger') { return new Promise((res) => modal(title, text, [{ label: 'Cancel', fn: () => res(false) }, { label, cls, fn: () => res(true) }])); }
function field(label, value, placeholder) {
  const f = el('div', null, 'field'), id = 'f' + Math.random().toString(36).slice(2);
  const l = el('label', label); l.htmlFor = id; const i = el('input'); i.id = id; i.value = value || ''; i.placeholder = placeholder || '';
  f.append(l, i); return { node: f, input: i };
}

async function api(path, body) {
  const r = await fetch('/admin/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (r.status === 401 || r.status === 429) { signOut(data.error); throw new Error(data.error); }
  if (!r.ok) throw new Error(data.error || 'Request failed (' + r.status + ')');
  return data;
}

// A person cell: avatar, clickable name, account ID and last IP.
function person(u, id) {
  const wrap = el('div', null, 'person');
  if (!id || id === 'deleted-account') { wrap.append(el('div', '∅', 'avatar'), el('span', 'Deleted account', 'sub')); return wrap; }
  u = u || {};
  const info = el('div');
  info.append(btn(u.username ? '@' + u.username : 'No username', () => openUser(id), 'who'), el('small', id));
  if (u.ip) info.append(ipLink(u.ip));
  wrap.append(el('div', u.avatar || '🙂', 'avatar'), info);
  return wrap;
}
function ipLink(ip) { const b = btn('IP ' + ip, () => searchUsers(ip), 'ip'); b.title = 'Show every account that used this IP address'; return b; }

// ---------- actions (each asks first) ----------
function ban(userId, days, after) {
  const label = days >= 3650 ? 'permanently' : days === 1 ? 'for 1 day' : `for ${days} days`;
  const r = field('Reason (saved with the ban)', 'Broke the rules');
  modal(`Ban this account ${label}?`, ['Their current call ends straight away and they cannot talk to anyone until the ban ends.', r.node], [
    { label: 'Cancel', fn: () => {} },
    { label: 'Ban ' + label, cls: 'danger', fn: async () => { await api('ban', { userId, days, reason: r.input.value.trim() || 'Broke the rules' }); toast('Account banned ' + label + '.'); refresh(after); } },
  ]);
}
async function unban(userId, after) { if (!(await ask('Lift this ban?', 'They will be able to talk to people again straight away.', 'Lift ban', 'primary'))) return; await api('unban', { userId }); toast('Ban lifted.'); refresh(after); }
async function setStatus(id, status, after) { await api('report-status', { id, status }); toast(status === 'open' ? 'Report reopened.' : 'Report marked ' + status + '.'); refresh(after); }
async function endCall(userId, after) { if (!(await ask('End this call?', 'Both people go back to the start. Nobody is banned.', 'End call'))) return; await api('end-session', { userId }); toast('Call ended.'); refresh(after); }
async function disconnect(userId, after) { if (!(await ask('Disconnect this person?', 'Their connection closes now. They can come back unless they are banned.', 'Disconnect'))) return; await api('disconnect', { userId }); toast('Disconnected.'); refresh(after); }
function deleteUser(userId) {
  const f = field('Type DELETE to confirm', '', 'DELETE');
  modal('Delete this account permanently?', ['This removes the account, its friends, private messages and blocks. Reports about it are kept. It cannot be undone.', f.node], [
    { label: 'Cancel', fn: () => {} },
    { label: 'Delete account', cls: 'danger', fn: async () => {
      if (f.input.value.trim().toUpperCase() !== 'DELETE') { toast('Type DELETE to confirm.'); return false; }
      await api('delete-user', { userId }); toast('Account deleted.'); $('userView').replaceChildren(); $('usersPanel').hidden = false; loadUsers();
    } },
  ]);
}
function refresh(after) { Promise.resolve(after ? after() : loadPage()).catch(() => {}); loadLive().catch(() => {}); }

// ---------- navigation ----------
const NAMES = { dashboard: 'Dashboard', analytics: 'Analytics', users: 'All users', banned: 'Banned / suspended', reports: 'Reports & moderation', support: 'Support messages', live: 'Live activity', system: 'System health' };
function setMenu(open) { $('sidebar').classList.toggle('open', open); $('menu').setAttribute('aria-expanded', String(open)); }
$('menu').addEventListener('click', (e) => { e.stopPropagation(); setMenu(!$('sidebar').classList.contains('open')); });
document.querySelector('.main').addEventListener('click', () => { if ($('sidebar').classList.contains('open')) setMenu(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { setMenu(false); closeModal(); } });
document.querySelectorAll('.nav button').forEach((b) => b.addEventListener('click', () => go(b.dataset.page)));
document.querySelectorAll('[data-go]').forEach((b) => b.addEventListener('click', () => go(b.dataset.go)));
$('bell').addEventListener('click', () => go('reports'));
function go(p, noLoad) {
  page = p;
  document.querySelectorAll('.page').forEach((x) => x.classList.toggle('active', x.id === 'page-' + p));
  document.querySelectorAll('.nav button').forEach((x) => x.classList.toggle('active', x.dataset.page === p));
  $('crumb').textContent = NAMES[p] || 'Dashboard';
  setMenu(false); window.scrollTo({ top: 0 });
  if (!noLoad) loadPage();
}
function loadPage() {
  const run = { dashboard: loadDashboard, analytics: loadAnalytics, users: () => ($('userView').childElementCount ? null : loadUsers()), banned: loadBans, reports: loadReports, support: loadMessages, live: loadLive, system: loadLive }[page];
  return Promise.resolve(run && run()).catch((e) => toast(e.message));
}
async function overview() { ov = await api('overview'); return ov; }

// ---------- live data (every 5 seconds) ----------
function stat(icon, label, value, foot, alert) {
  const s = el('div', null, 'stat' + (alert ? ' alert' : ''));
  const top = el('div', null, 'stat-top'); top.append(el('span', label), el('span', icon, 'stat-icon'));
  s.append(top, el('div', String(value), 'value'));
  if (foot) { const f = el('div', null, 'foot'); if (foot instanceof Node) f.append(foot); else f.textContent = foot; s.append(f); }
  return s;
}
function healthItems(d) {
  const H = d.health;
  return [
    [H.database.persistent ? 'ok' : 'bad', 'Database', H.database.persistent ? `Postgres connected (${H.database.ms} ms)` : 'Temporary file only. Accounts, reports, bans and IPs are wiped when the server restarts. Set DATABASE_URL.'],
    [H.botCheck.ok ? 'ok' : 'warn', 'Bot check (Cloudflare)', H.botCheck.ok ? 'Real keys active' : 'Test keys: everyone passes. Set TURNSTILE_SITE_KEY and TURNSTILE_SECRET.'],
    [H.callRelay.ok ? 'ok' : 'warn', 'Call relay (TURN)', H.callRelay.ok ? 'On: calls work on mobile data and IPs stay hidden' : 'Off: calls can fail on mobile data and strangers can see IPs. Set TURN_URL.'],
    [H.aiModeration.ok ? 'ok' : 'warn', 'AI moderation', H.aiModeration.ok ? 'On' : 'Off (word filter only). Set ANTHROPIC_API_KEY.'],
    [H.legalInfo.ok ? 'ok' : 'warn', 'Legal details', H.legalInfo.ok ? 'Operator, email and country set' : 'Set OPERATOR_NAME, CONTACT_EMAIL and OPERATOR_COUNTRY.'],
  ];
}
const HB = { ok: ['Working', 'green'], warn: ['Needs setup', 'amber'], bad: ['Problem', 'red'] };
async function loadLive() {
  const d = await api('live'); live = d;
  const h = new Date().getHours();
  $('greet').textContent = (h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening') + ', Admin.';
  $('updated').textContent = 'Updated ' + new Date(d.now).toLocaleTimeString() + '.';
  $('reportCount').hidden = !d.openReports; $('reportCount').textContent = d.openReports;
  $('banCount').hidden = !d.activeBans; $('banCount').textContent = d.activeBans;

  // dashboard cards
  const voice = d.sessions.filter((s) => s.mode === 'voice').length;
  $('kpis').replaceChildren(
    stat('♙', 'Total accounts', d.members, 'all time'),
    stat('◉', 'Online now', d.usersOnline, `${d.connections} open connections`),
    stat('▣', 'Active calls', d.activeCalls, `${voice} voice · ${d.activeCalls - voice} text`),
    stat('⚑', 'Pending reports', d.openReports, el('span', d.openReports ? 'Needs attention' : 'All clear', d.openReports ? 'down' : 'up'), d.openReports > 0),
    stat('⇄', 'Waiting for a match', d.waiting.voice + d.waiting.text, `${d.waiting.voice} voice · ${d.waiting.text} text`),
    stat('▲', 'Peak online today', d.peakToday, 'most at the same time'),
    stat('＋', 'New accounts today', d.newToday, 'since midnight (UTC)'),
    stat('⊘', 'Banned users', d.activeBans, 'bans active now'),
  );
  // health (dashboard mini + system page)
  const items = healthItems(d), worst = items.some((i) => i[0] === 'bad') ? 'bad' : items.some((i) => i[0] === 'warn') ? 'warn' : 'ok';
  $('healthBadge').className = 'badge ' + { ok: 'green', warn: 'amber', bad: 'red' }[worst];
  $('healthBadge').textContent = { ok: 'Operational', warn: 'Needs setup', bad: 'Action needed' }[worst];
  const mini = $('healthMini'), full = $('health'); mini.replaceChildren(); full.replaceChildren();
  for (const [st, name, text] of items) {
    for (const [box, cls] of [[mini, 'setting'], [full, 'setting big']]) {
      const row = el('div', null, cls), info = el('div'); info.append(el('strong', name), el('small', text));
      row.append(info, badge(...HB[st])); box.append(row);
    }
  }
  const srv = el('dl', null, 'facts');
  for (const [a, b] of [['Up for', uptime(d.uptime)], ['Memory', d.memoryMb + ' MB'], ['Open connections', String(d.connections)], ['Database', d.health.database.kind === 'postgres' ? 'Postgres' : 'Temporary file'], ['Checked', new Date(d.now).toLocaleTimeString()]]) srv.append(el('dt', a), el('dd', b));
  $('server').replaceChildren(srv);

  // live page
  $('liveStats').replaceChildren(
    stat('◉', 'Online users', d.usersOnline, `${d.connections} connections`),
    stat('⇄', 'Searching for match', d.waiting.voice + d.waiting.text, `${d.waiting.voice} voice · ${d.waiting.text} text`),
    stat('▣', 'Voice calls', voice, 'right now'),
    stat('▤', 'Text chats', d.activeCalls - voice, 'right now'),
  );
  const tb = $('sessions'); tb.replaceChildren();
  if (!d.sessions.length) emptyRow(tb, 7, 'Nobody is in a call right now.');
  d.sessions.forEach((s, i) => {
    const tr = el('tr'), a = el('td'), b = el('td'), act = el('td'), st = el('td');
    a.append(person({ username: s.a.nick, avatar: s.a.avatar, ip: s.a.ip }, s.a.id));
    b.append(person({ username: s.b.nick, avatar: s.b.avatar, ip: s.b.ip }, s.b.id));
    act.append(btn('End call', () => endCall(s.a.id), 'action bad'));
    st.append(badge('Connected', 'green'));
    tr.append(el('td', 'SES-' + String(i + 1).padStart(3, '0')), el('td', (s.mode === 'voice' ? 'Voice call' : 'Text chat') + (s.kind === 'friend' ? ' · friends' : '')), a, b, el('td', clock(s.since)), st, act);
    tb.append(tr);
  });
  return d;
}

// ---------- dashboard ----------
const nameOf = (users, id) => (id === 'deleted-account' ? 'deleted account' : users[id] && users[id].username ? '@' + users[id].username : 'account ' + String(id).slice(0, 6));
async function loadDashboard() {
  const [, o, u] = await Promise.all([loadLive(), overview(), api('users')]);
  const ev = [];
  for (const x of u.users) ev.push({ ts: x.createdAt, sym: '♙', t: 'New account', s: (x.username ? '@' + x.username : 'Anonymous') + ' joined', id: x.id });
  for (const r of o.reports.slice(0, 8)) ev.push({ ts: r.ts, sym: '⚑', t: 'New report submitted', s: (REASONS[r.reason] || r.reason) + ' · ' + nameOf(o.users, r.reported), id: r.reported });
  for (const b of o.bans.slice(0, 5)) ev.push({ ts: b.ts, sym: '⊘', t: 'Account banned', s: nameOf(o.users, b.user_id) + ' · ' + (b.reason || ''), id: b.user_id });
  for (const c of o.contacts.slice(0, 5)) ev.push({ ts: c.ts, sym: '✉', t: 'Support message', s: (c.topic || '') + ' · ' + (c.name || 'no name') });
  ev.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  const rec = $('recent'); rec.replaceChildren();
  if (!ev.length) rec.append(el('div', 'Nothing yet.', 'empty-note'));
  for (const e of ev.slice(0, 6)) {
    const row = el('div', null, 'activity'), info = el('div');
    info.append(el('strong', e.t), el('small', e.s));
    row.append(el('span', e.sym, 'symbol'), info, el('time', ago(e.ts)));
    if (e.id && e.id !== 'deleted-account') { row.style.cursor = 'pointer'; row.addEventListener('click', () => openUser(e.id)); }
    rec.append(row);
  }
  const q = $('queue'); q.replaceChildren();
  const open = o.reports.filter((r) => (r.status || 'open') === 'open');
  if (!open.length) q.append(el('div', 'No reports waiting. All clear.', 'empty-note'));
  for (const r of open.slice(0, 4)) {
    const row = el('div', null, 'setting'), info = el('div');
    info.append(el('strong', REASONS[r.reason] || r.reason), el('small', `Report #R-${r.id} · ${nameOf(o.users, r.reported)} · ${ago(r.ts)}`));
    row.append(info, URGENT.has(r.reason) ? badge('Urgent', 'red') : badge('Normal', 'amber'));
    row.style.cursor = 'pointer'; row.addEventListener('click', () => review(r));
    q.append(row);
  }
  await loadActivityChart();
}
$('refreshDash').addEventListener('click', () => loadDashboard().then(() => toast('Dashboard refreshed.')).catch((e) => toast(e.message)));
$('actRange').addEventListener('change', () => { actDays = Number($('actRange').value); loadActivityChart().catch((e) => toast(e.message)); });
async function loadActivityChart() {
  const rows = fillDays((await api('stats?days=' + Math.max(7, actDays))).rows, actDays);
  $('actSub').textContent = `Voice calls and text chats · last ${actDays} days`;
  const box = $('actChart'); box.replaceChildren(); box.className = 'chartbox';
  box.append(barChart(rows.map((r) => ({ day: r.day, vals: [r.voice, r.text_chats] })), ['#6f3a74', '#c07aa8'], ['voice calls', 'text chats'], box));
}

// ---------- analytics ----------
const CHARTS = [
  ['calls', 'Calls started', 'All calls and chats that connected', '#8b4a8f', 'calls'],
  ['new_users', 'New accounts', 'Accounts created per day', '#8b4a8f', 'new accounts'],
  ['peak_online', 'Peak people online', 'Most people online at once', '#8b4a8f', 'people at peak'],
  ['voice', 'Voice calls', 'Voice calls that connected', '#8b4a8f', 'voice calls'],
  ['reports', 'Reports', 'Reports sent by users', '#c2410c', 'reports'],
  ['bans', 'Bans', 'Automatic and manual bans', '#c2410c', 'bans'],
];
function fillDays(rows, n) {
  const by = new Map(rows.map((r) => [r.day, r])), out = [];
  for (let i = n - 1; i >= 0; i--) {
    const k = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10), r = by.get(k) || {};
    out.push({ day: k, calls: +r.calls || 0, voice: +r.voice || 0, text_chats: +r.text_chats || 0, reports: +r.reports || 0, bans: +r.bans || 0, new_users: +r.new_users || 0, peak_online: +r.peak_online || 0 });
  }
  return out;
}
$('rangeFilter').addEventListener('change', () => { rangeDays = Number($('rangeFilter').value); loadAnalytics().catch((e) => toast(e.message)); });
async function loadAnalytics() {
  statsRows = fillDays((await api('stats?days=' + rangeDays)).rows, rangeDays);
  const sum = (f) => statsRows.reduce((a, r) => a + r[f], 0);
  $('anaStats').replaceChildren(
    stat('▣', 'Calls started', sum('calls'), `last ${rangeDays} days`),
    stat('♙', 'New accounts', sum('new_users'), `last ${rangeDays} days`),
    stat('▲', 'Highest peak online', Math.max(...statsRows.map((r) => r.peak_online)), 'most at once'),
    stat('⚑', 'Reports', sum('reports'), `${sum('bans')} bans in the same period`),
  );
  $('statsNote').textContent = 'Days are in UTC. Counting started when the dashboard was installed' + (live && !live.health.database.persistent ? '; without a database the numbers reset when the server restarts.' : '.');
  drawCharts(); drawTable();
}
function drawCharts() {
  const box = $('charts'); box.replaceChildren();
  for (const [f, title, sub, color, unit] of CHARTS) {
    const p = el('div', null, 'panel'), total = statsRows.reduce((a, r) => a + r[f], 0), max = Math.max(...statsRows.map((r) => r[f]));
    p.append(el('div', title, 'panel-title'), el('div', sub, 'sub'), el('div', f === 'peak_online' ? `Highest: ${max}` : `${total} in ${rangeDays} days`, 'chartsum'));
    const c = el('div', null, 'chartbox'); p.append(c); box.append(p);
    c.append(barChart(statsRows.map((r) => ({ day: r.day, vals: [r[f]] })), [color], [unit], c));
  }
}
function drawTable() {
  const table = el('table'), thead = el('thead'), hr = el('tr');
  for (const h of ['Day', 'Calls', 'Voice', 'Text', 'New accounts', 'Peak online', 'Reports', 'Bans']) hr.append(el('th', h));
  thead.append(hr); table.append(thead);
  const tb = el('tbody');
  for (const r of [...statsRows].reverse()) { const tr = el('tr'); for (const v of [r.day, r.calls, r.voice, r.text_chats, r.new_users, r.peak_online, r.reports, r.bans]) tr.append(el('td', String(v))); tb.append(tr); }
  table.append(tb); const w = el('div', null, 'tablewrap'); w.append(table); $('statsTable').replaceChildren(w);
}
$('tableToggle').addEventListener('click', () => {
  const open = $('statsTable').hidden; $('statsTable').hidden = !open;
  $('tableToggle').setAttribute('aria-expanded', String(open)); $('tableToggle').textContent = open ? 'Hide table' : 'Show table';
});

// Bar chart: one bar per day, or side-by-side bars when there are two measures (the legend sits under that chart).
function niceMax(m) { if (m <= 4) return 4; const p = Math.pow(10, Math.floor(Math.log10(m))); for (const k of [1, 2, 2.5, 5, 10]) if (k * p >= m) return k * p; return 10 * p; }
function barChart(data, colors, units, holder) {
  const NS = 'http://www.w3.org/2000/svg';
  const W = Math.max(260, holder.clientWidth || 500), H = 175, L = 30, B = 22, T = 6;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${units.join(' and ')} per day, last ${data.length} days`);
  const mk = (tag, attrs, parent) => { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); (parent || svg).append(n); return n; };
  const top = niceMax(Math.max(...data.flatMap((d) => d.vals)));
  const y = (v) => T + (H - B - T) * (1 - v / top), base = H - B;
  const grid = mk('g', { class: 'grid' }), axis = mk('g', { class: 'axis' });
  for (const v of [0, top / 2, top]) {
    mk('line', { x1: L, x2: W, y1: y(v), y2: y(v) }, grid);
    const t = mk('text', { x: L - 6, y: y(v) + 3, 'text-anchor': 'end' }, axis); t.textContent = Number.isInteger(v) ? v : v.toFixed(1);
  }
  const step = (W - L) / data.length, n = colors.length;
  const groupW = Math.max(2, Math.min(step - 4, n === 1 ? 28 : 40)), bw = Math.max(2, (groupW - 2 * (n - 1)) / n); // 2px gap between bars
  const label = (d) => new Date(d + 'T00:00:00Z').toLocaleDateString(undefined, data.length <= 7 ? { weekday: 'short', timeZone: 'UTC' } : { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const every = Math.ceil(data.length / 7);
  data.forEach((d, i) => {
    const gx = L + i * step + (step - groupW) / 2, bars = [];
    if ((data.length - 1 - i) % every === 0) { const t = mk('text', { x: L + i * step + step / 2, y: H - 6, 'text-anchor': 'middle' }, axis); t.textContent = label(d.day); }
    d.vals.forEach((v, j) => {
      if (v <= 0) return;
      const x = gx + j * (bw + 2), h = base - y(v), r = Math.min(4, bw / 2, h); // rounded top, flat on the baseline
      bars.push(mk('path', { class: 'bar', fill: colors[j], d: `M${x},${base} V${base - h + r} Q${x},${base - h} ${x + r},${base - h} H${x + bw - r} Q${x + bw},${base - h} ${x + bw},${base - h + r} V${base} Z` }));
    });
    const hit = mk('rect', { class: 'hit', x: L + i * step, y: T, width: step, height: H - B - T });
    const show = (e) => { bars.forEach((b) => b.classList.add('hl')); tip(`${label(d.day)} · ` + d.vals.map((v, j) => `${v} ${units[j]}`).join(' · '), e); };
    hit.addEventListener('mousemove', show); hit.addEventListener('mouseenter', show);
    hit.addEventListener('mouseleave', () => { bars.forEach((b) => b.classList.remove('hl')); $('tip').hidden = true; });
  });
  return svg;
}
function tip(text, e) { const t = $('tip'); t.textContent = text; t.hidden = false; t.style.left = Math.max(8, Math.min(e.clientX + 12, innerWidth - t.offsetWidth - 8)) + 'px'; t.style.top = (e.clientY - 34) + 'px'; }
let resizeT; addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (page === 'analytics' && statsRows.length) drawCharts(); if (page === 'dashboard') loadActivityChart().catch(() => {}); }, 200); });

// ---------- all users ----------
let usersList = [];
$('userForm').addEventListener('submit', (e) => { e.preventDefault(); searchUsers($('userQ').value); });
$('userFilter').addEventListener('change', drawUsers);
$('usersRefresh').addEventListener('click', () => { $('userView').replaceChildren(); $('usersPanel').hidden = false; loadUsers().then(() => toast('List refreshed.')); });
function searchUsers(q) {
  $('userQ').value = q; $('userView').replaceChildren(); $('usersPanel').hidden = false;
  if (page !== 'users') go('users', true);
  loadUsers();
}
async function loadUsers() {
  const q = $('userQ').value.trim(); $('userErr').textContent = '';
  try {
    if (q && isIp(q)) {
      const d = await api('user?q=' + encodeURIComponent(q));
      usersList = d.accounts.map((a) => ({ ...a, ip: q, ban: a.banned ? {} : null }));
      $('usersNote').textContent = `${usersList.length} account${usersList.length === 1 ? '' : 's'} used IP ${q}. Several accounts can be one person with extra accounts, or people sharing a home, school or mobile network.`;
    } else {
      usersList = (await api('users?q=' + encodeURIComponent(q))).users;
      $('usersNote').textContent = `Showing ${usersList.length} account${usersList.length === 1 ? '' : 's'}, most recently active first${q ? ' matching "' + q + '"' : ''}.`;
    }
  } catch (e) { usersList = []; $('userErr').textContent = e.message; $('usersNote').textContent = ''; }
  drawUsers();
}
function drawUsers() {
  const f = $('userFilter').value, tb = $('usersBody'); tb.replaceChildren();
  const list = usersList.filter((u) => !f || (f === 'online' ? u.online : f === 'banned' ? !!u.ban : !u.online));
  if (!list.length) emptyRow(tb, 6, 'No accounts match.');
  for (const u of list) {
    const tr = el('tr'), who = el('td'), ipc = el('td'), st = el('td'), act = el('td');
    who.append(person({ username: u.username, avatar: u.avatar }, u.id));
    if (u.ip) ipc.append(ipLink(u.ip)); else ipc.textContent = '—';
    st.append(u.ban ? badge('Banned', 'red') : u.online ? badge('Online', 'green') : badge('Offline', 'gray'));
    act.append(btn('View', () => openUser(u.id)));
    act.append(u.ban ? btn('Unban', () => unban(u.id, loadUsers)) : btn('Ban', () => ban(u.id, 7, loadUsers), 'action bad'));
    tr.append(who, el('td', u.createdAt ? day(u.createdAt) : '—'), el('td', u.online ? 'Online now' : ago(u.lastSeen)), ipc, st, act);
    tb.append(tr);
  }
}
function openUser(id) { if (page !== 'users') go('users', true); loadUser(id); }
async function loadUser(id) {
  let d;
  try { d = await api('user?q=' + encodeURIComponent(id)); } catch (e) { toast(e.message); return; }
  if (d.ip) { searchUsers(d.ip); return; }
  const u = d.user, again = () => loadUser(u.id);
  $('usersPanel').hidden = true;
  const back = btn('← All users', () => { $('userView').replaceChildren(); $('usersPanel').hidden = false; loadUsers(); }, 'btn line back');
  const wrap = el('div', null, 'profile');

  const left = el('div', null, 'panel');
  const top = el('div', null, 'person');
  const nm = el('div'); nm.append(el('div', u.username ? '@' + u.username : 'No username', 'name'), el('small', u.id));
  top.append(el('div', u.avatar || '🙂', 'big'), nm); left.append(top);
  const tags = el('div', null, 'btnrow');
  tags.append(d.online ? badge('Online', 'green') : badge('Offline', 'gray'));
  if (d.inCall) tags.append(badge(`In a ${d.inCall.mode} call · ${clock(d.inCall.since)}`, 'blue')); else if (d.searching) tags.append(badge('Searching', 'blue'));
  if (d.ban) tags.append(badge('Banned until ' + when(d.ban.until), 'red'));
  left.append(tags);
  const f = el('dl', null, 'facts');
  for (const [a, b] of [['Joined', when(u.createdAt)], ['Last seen', d.online ? 'now' : when(u.lastSeen)], ['Accepted Terms', u.termsAt ? when(u.termsAt) + ' (v' + u.termsVersion + ')' : 'not yet'],
    ['Country', u.country || '—'], ['Bio', u.bio || '—'], ['Friends', String(d.friends)], ['Reports about them', String(d.reports.length)], ['Reports they made', String(d.reportsMade)], ...(d.ban ? [['Ban reason', d.ban.reason || '—']] : [])]) f.append(el('dt', a), el('dd', b));
  left.append(f);
  left.append(el('div', 'IP addresses', 'section-title'));
  if (!d.ips.length) left.append(el('p', 'None recorded yet.', 'sub'));
  else {
    const t = el('table'), tb = el('tbody');
    for (const r of d.ips) { const tr = el('tr'), c = el('td'); c.append(ipLink(r.ip)); if (r.now) c.append(badge('now', 'green')); tr.append(c, el('td', 'first ' + when(r.first)), el('td', 'last ' + when(r.last))); tb.append(tr); }
    t.append(tb); const w = el('div', null, 'tablewrap'); w.append(t); left.append(w);
  }
  if (d.sameIp.length) {
    left.append(el('div', 'Other accounts on the same IP', 'section-title'), el('p', 'Could be the same person with a second account, or people sharing a home, school or mobile network.', 'sub'));
    for (const a of d.sameIp) { const row = el('div', null, 'acc'); row.append(person({ username: a.username, avatar: a.avatar, ip: a.ip }, a.id)); if (a.online) row.append(badge('Online', 'green')); if (a.banned) row.append(badge('Banned', 'red')); left.append(row); }
  }

  const right = el('div', null, 'panel');
  right.append(el('div', 'Actions', 'panel-title'), el('div', 'Every action asks you first.', 'sub'));
  const box = el('div', null, 'btnrow');
  if (d.inCall) box.append(btn('End current call', () => endCall(u.id, again)));
  if (d.online) box.append(btn('Disconnect now', () => disconnect(u.id, again)));
  if (d.ban) box.append(btn('Lift ban', () => unban(u.id, again)));
  else box.append(btn('Ban 1 day', () => ban(u.id, 1, again), 'action bad'), btn('Ban 7 days', () => ban(u.id, 7, again), 'action bad'), btn('Ban permanently', () => ban(u.id, 3650, again), 'action bad'));
  box.append(btn('Delete account', () => deleteUser(u.id), 'action bad'));
  right.append(box, el('div', 'Reports about this account', 'section-title'));
  if (!d.reports.length) right.append(el('p', 'None.', 'sub'));
  for (const r of d.reports.slice(0, 30)) {
    const row = el('div', null, 'setting'), info = el('div');
    info.append(el('strong', REASONS[r.reason] || r.reason), el('small', `#R-${r.id} · ${when(r.ts)}`));
    row.append(info, (r.status || 'open') === 'open' ? badge('Pending', 'amber') : badge(r.status === 'handled' ? 'Handled' : 'Dismissed', 'gray'));
    row.style.cursor = 'pointer'; row.addEventListener('click', () => review(r, again));
    right.append(row);
  }
  wrap.append(left, right);
  $('userView').replaceChildren(back, wrap);
}

// ---------- reports ----------
['repSearch', 'repCat', 'repStatus'].forEach((id) => $(id).addEventListener(id === 'repSearch' ? 'input' : 'change', drawReports));
$('rulesBtn').addEventListener('click', () => modal('Moderation guidelines', [
  'Automatic protection: each different person who reports someone counts 1 point (threats and underage reports count 2). 3 points in 24 hours gives an automatic 24-hour ban; 6 points in 7 days gives a 7-day ban.',
  'Threats, self-harm and underage reports are marked Urgent. Look at those first.',
  'A suggestion: 1 day for rude behaviour, 7 days for repeated harassment, permanently for threats, sexual content involving minors, or coming back after bans.',
  'If someone may be in danger, contact the local emergency services. Reports are kept for 12 months as evidence.',
], [{ label: 'Close', cls: 'primary', fn: () => {} }]));
async function loadReports() { await overview(); drawReports(); }
function drawReports() {
  if (!ov) return;
  const midnight = new Date(); midnight.setHours(0, 0, 0, 0);
  const open = ov.reports.filter((r) => (r.status || 'open') === 'open');
  $('repStats').replaceChildren(
    stat('⚑', 'Pending reports', open.length, el('span', open.length ? 'Needs attention' : 'All clear', open.length ? 'down' : 'up'), open.length > 0),
    stat('✓', 'Resolved today', ov.reports.filter((r) => r.status && r.status !== 'open' && Number(r.handled_at) >= midnight.getTime()).length, 'handled or dismissed'),
    stat('!', 'Urgent cases', open.filter((r) => URGENT.has(r.reason)).length, 'threats, self-harm, underage'),
    stat('▥', 'Reports this week', ov.reports.filter((r) => r.ts >= Date.now() - 7 * 86400000).length, 'last 7 days'),
  );
  const s = $('repSearch').value.trim().toLowerCase(), cat = $('repCat').value, stF = $('repStatus').value;
  const list = ov.reports.filter((r) => (stF === 'all' || (r.status || 'open') === stF) && (!cat || r.reason === cat) &&
    (!s || ('#r-' + r.id).includes(s) || String(r.id) === s || String(r.reported).toLowerCase().includes(s) || nameOf(ov.users, r.reported).toLowerCase().includes(s)));
  const tb = $('reports'); tb.replaceChildren();
  if (!list.length) emptyRow(tb, 7, stF === 'open' ? 'No pending reports. All clear.' : 'No reports match.');
  for (const r of list) {
    const st = r.status || 'open', tr = el('tr'), who = el('td'), pr = el('td'), sc = el('td'), act = el('td');
    who.append(person(ov.users[r.reported], r.reported));
    pr.append(URGENT.has(r.reason) ? badge('Urgent', 'red') : r.reason === 'spam' || r.reason === 'other' ? badge('Low', 'gray') : badge('Normal', 'amber'));
    sc.append(st === 'open' ? badge('Pending', 'amber') : st === 'handled' ? badge('Handled', 'green') : badge('Dismissed', 'gray'));
    act.append(btn('Review', () => review(r)));
    tr.append(el('td', '#R-' + r.id), who, el('td', REASONS[r.reason] || r.reason), el('td', ago(r.ts)), pr, sc, act);
    tb.append(tr);
  }
}
// Review a report: who, what, the messages sent with it, and every decision in one place.
function review(r, after) {
  const users = (ov && ov.users) || {}, st = r.status || 'open';
  const banned = !!(ov && ov.bans.some((b) => b.user_id === r.reported));
  const facts = el('dl', null, 'facts');
  for (const [a, b] of [['Report', '#R-' + r.id], ['Reason', REASONS[r.reason] || r.reason], ['Reported', nameOf(users, r.reported)], ['Reported by', nameOf(users, r.reporter)], ['Sent', when(r.ts)], ['Status', st]]) facts.append(el('dt', a), el('dd', b));
  const body = [facts];
  if (r.context) body.push(el('div', 'What the reporter sent', 'section-title'), el('pre', r.context));
  else body.push(el('p', 'No messages were attached (for example a voice call).'));
  const done = after || (() => (page === 'dashboard' ? loadDashboard() : loadReports()));
  const later = (f) => () => { setTimeout(f, 0); };
  const acts = [{ label: 'Close', fn: () => {} }];
  if (r.reported !== 'deleted-account') acts.push({ label: 'Open profile', fn: later(() => openUser(r.reported)) });
  if (st === 'open') acts.push({ label: 'Dismiss', fn: () => setStatus(r.id, 'dismissed', done) }, { label: 'Mark handled', cls: 'primary', fn: () => setStatus(r.id, 'handled', done) });
  else acts.push({ label: 'Reopen', fn: () => setStatus(r.id, 'open', done) });
  if (r.reported !== 'deleted-account') {
    if (banned) acts.push({ label: 'Lift ban', fn: later(() => unban(r.reported, done)) });
    else acts.push({ label: 'Ban 1 day', cls: 'danger', fn: later(() => ban(r.reported, 1, done)) }, { label: 'Ban 7 days', cls: 'danger', fn: later(() => ban(r.reported, 7, done)) }, { label: 'Ban permanently', cls: 'danger', fn: later(() => ban(r.reported, 3650, done)) });
  }
  modal('Review report', body, acts);
}

// ---------- banned ----------
['banSearch', 'banFilter'].forEach((id) => $(id).addEventListener(id === 'banSearch' ? 'input' : 'change', drawBans));
async function loadBans() { await overview(); drawBans(); }
function drawBans() {
  if (!ov) return;
  const s = $('banSearch').value.trim().toLowerCase(), f = $('banFilter').value, tb = $('bans'); tb.replaceChildren();
  const perm = (b) => b.until - (Number(b.ts) || Date.now()) > 365 * 86400000;
  const list = ov.bans.filter((b) => (!f || (f === 'perm') === perm(b)) && (!s || b.user_id.toLowerCase().includes(s) || nameOf(ov.users, b.user_id).toLowerCase().includes(s) || (b.reason || '').toLowerCase().includes(s)));
  if (!list.length) emptyRow(tb, 5, ov.bans.length ? 'No bans match.' : 'Nobody is banned right now.');
  for (const b of list) {
    const tr = el('tr'), who = el('td'), r = el('td'), act = el('td');
    who.append(person(ov.users[b.user_id], b.user_id));
    r.append(perm(b) ? badge('Permanent ban', 'red') : badge('Suspended', 'amber'));
    act.append(btn('View', () => openUser(b.user_id)), btn('Lift ban', () => unban(b.user_id)));
    tr.append(who, el('td', b.reason || '—', 'wrapcell'), r, el('td', perm(b) ? 'Never' : when(b.until)), act);
    tb.append(tr);
  }
}

// ---------- support messages ----------
['msgSearch', 'msgTopic'].forEach((id) => $(id).addEventListener(id === 'msgSearch' ? 'input' : 'change', drawMessages));
async function loadMessages() { await overview(); drawMessages(); }
const TOPIC = { safety: ['Safety', 'red'], question: ['Question', 'blue'], idea: ['Idea', 'green'], bug: ['Bug', 'amber'], other: ['Other', 'gray'] };
function drawMessages() {
  if (!ov) return;
  const s = $('msgSearch').value.trim().toLowerCase(), t = $('msgTopic').value, tb = $('contacts'); tb.replaceChildren();
  const list = ov.contacts.filter((c) => (!t || c.topic === t) && (!s || [c.message, c.name, c.email].some((x) => (x || '').toLowerCase().includes(s))));
  if (!list.length) emptyRow(tb, 6, 'No messages.');
  for (const c of list) {
    const tr = el('tr'), topic = el('td'), from = el('td'), act = el('td');
    topic.append(badge(...(TOPIC[c.topic] || [c.topic || 'Other', 'gray'])));
    const p = el('div', null, 'person'), info = el('div'); info.append(el('strong', c.name || '(no name)'), el('small', c.email || 'no email'));
    p.append(el('div', (c.name || '?').slice(0, 1).toUpperCase(), 'avatar'), info); from.append(p);
    const msg = (c.message || '').replace(/\s+/g, ' ');
    act.append(btn('Open', () => openMessage(c)));
    tr.append(el('td', '#T-' + c.id), topic, from, el('td', msg.length > 60 ? msg.slice(0, 60) + '…' : msg, 'wrapcell'), el('td', ago(c.ts)), act);
    tb.append(tr);
  }
}
function openMessage(c) {
  const facts = el('dl', null, 'facts');
  for (const [a, b] of [['Ticket', '#T-' + c.id], ['Topic', c.topic], ['From', c.name || '(no name)'], ['Email', c.email || '—'], ['Sent', when(c.ts)]]) facts.append(el('dt', a), el('dd', b));
  const acts = [{ label: 'Close', fn: () => {} }];
  if (c.userId) acts.push({ label: 'Open account', fn: () => { setTimeout(() => openUser(c.userId), 0); } });
  if (c.email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email)) acts.push({ label: 'Reply by email', cls: 'primary', fn: () => { location.href = 'mailto:' + encodeURIComponent(c.email) + '?subject=' + encodeURIComponent('Re: your message to Strangers on Air'); } });
  modal('Support message', [facts, el('pre', c.message || '')], acts);
}
$('liveRefresh').addEventListener('click', () => loadLive().then(() => toast('Live data refreshed.')).catch((e) => toast(e.message)));

// ---------- sign in / out, live refresh ----------
function startLive() {
  clearInterval(liveTimer);
  liveTimer = setInterval(() => {
    const paused = document.hidden; $('liveDot').classList.toggle('paused', paused);
    if (!paused) loadLive().catch(() => {});
  }, 5000);
}
async function signIn() {
  $('err').textContent = '';
  try { await api('live'); } catch (e) { $('err').textContent = e.message; return; }
  $('login').hidden = true; $('app').hidden = false;
  go('dashboard'); startLive();
}
function signOut(msg) {
  clearInterval(liveTimer); sessionStorage.removeItem('soa-admin-key'); key = '';
  $('login').hidden = false; $('app').hidden = true; closeModal();
  $('key').value = ''; if (msg) $('err').textContent = msg;
}
$('loginForm').addEventListener('submit', (e) => { e.preventDefault(); key = $('key').value.trim(); sessionStorage.setItem('soa-admin-key', key); signIn(); });
$('logout').addEventListener('click', () => signOut());
if (key) signIn();
