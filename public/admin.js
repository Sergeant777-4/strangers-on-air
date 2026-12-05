// Strangers on Air — admin dashboard.
// Live overview, report queue, user lookup, bans, contact messages and activity charts.
// Everything users wrote is inserted with textContent, never as HTML.
const $ = (id) => document.getElementById(id);
let key = sessionStorage.getItem('soa-admin-key') || '';
let tab = 'overview', reportFilter = 'open', rangeDays = 30, liveTimer = null, lastOverview = null;

// ---------- helpers ----------
function el(tag, text, cls) { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; }
function btn(text, onClick, cls) { const b = el('button', text, cls); b.type = 'button'; b.onclick = onClick; return b; }
const when = (ts) => (ts ? new Date(Number(ts)).toLocaleString() : '—');
const ago = (ts) => {
  if (!ts) return '—';
  const s = Math.max(0, Math.round((Date.now() - Number(ts)) / 1000));
  if (s < 60) return s + 's'; if (s < 3600) return Math.floor(s / 60) + 'm ' + (s % 60) + 's';
  if (s < 86400) return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm'; return Math.floor(s / 86400) + 'd';
};
const dur = (sec) => (sec < 3600 ? Math.floor(sec / 60) + ' min' : sec < 86400 ? Math.floor(sec / 3600) + ' h ' + Math.floor((sec % 3600) / 60) + ' min' : Math.floor(sec / 86400) + ' days');
function emptyRow(tbody, cols, text) { const tr = el('tr'); const td = el('td', text, 'empty'); td.colSpan = cols; tr.append(td); tbody.append(tr); }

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

// A clickable account name that opens it in the Users tab.
function whoLink(users, id) {
  const wrap = el('div');
  if (!id || id === 'deleted-account') { wrap.append(el('span', 'deleted account', 'muted')); return wrap; }
  const u = (users && users[id]) || {};
  const b = btn((u.avatar ? u.avatar + ' ' : '') + (u.username ? '@' + u.username : 'account'), () => openUser(id), 'who');
  wrap.append(b, el('div', id, 'id'));
  if (u.ip) wrap.append(ipLink(u.ip));
  return wrap;
}
// An IP address you can click to see every account that used it.
function ipLink(ip) {
  const b = btn('IP ' + ip, () => openUser(ip), 'ip');
  b.title = 'Show every account that used this IP address';
  return b;
}

// ---------- actions (each asks first) ----------
async function ban(userId, days, after) {
  const label = days >= 3650 ? 'for good' : days === 1 ? 'for 1 day' : `for ${days} days`;
  const reason = prompt(`Ban this account ${label}?\nIt ends their current call straight away.\n\nReason (saved with the ban):`, 'Broke the rules');
  if (reason === null) return;
  await api('ban', { userId, days, reason }); refresh(after);
}
async function unban(userId, after) { if (!confirm('Lift the ban on this account?')) return; await api('unban', { userId }); refresh(after); }
async function setStatus(id, status) { await api('report-status', { id, status }); refresh(); }
async function endCall(userId, after) { if (!confirm('End this person\'s current call?')) return; await api('end-session', { userId }); refresh(after); }
async function disconnect(userId, after) { if (!confirm('Disconnect this person now? They can reconnect unless they are banned.')) return; await api('disconnect', { userId }); refresh(after); }
async function deleteUser(userId) {
  const t = prompt('Permanently delete this account, its friends, private messages and blocks?\nReports about it are kept.\n\nType DELETE to confirm:');
  if (t === null) return;
  if (t.trim().toUpperCase() !== 'DELETE') { alert('Not deleted.'); return; }
  await api('delete-user', { userId }); $('userView').replaceChildren(el('p', 'Account deleted.', 'muted'));
}
function refresh(after) { if (after) after(); else loadTab(); loadBadges(); }

// ---------- tabs ----------
document.querySelectorAll('.side button').forEach((b) => b.addEventListener('click', () => showTab(b.dataset.tab)));
const TAB_NAMES = { overview: 'Dashboard', activity: 'Activity', users: 'Users', reports: 'Reports', bans: 'Bans', messages: 'Messages' };
function setMenu(open) { $('sidebar').classList.toggle('open', open); $('menu').setAttribute('aria-expanded', String(open)); }
$('menu').addEventListener('click', () => setMenu(!$('sidebar').classList.contains('open')));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMenu(false); });
document.querySelector('.main').addEventListener('click', (e) => { if ($('sidebar').classList.contains('open') && !e.target.closest('#menu')) setMenu(false); });
function showTab(name) {
  tab = name;
  $('crumb').textContent = TAB_NAMES[name] || 'Dashboard';
  setMenu(false);
  window.scrollTo({ top: 0 });
  document.querySelectorAll('.side button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  document.querySelectorAll('.tab').forEach((s) => { s.hidden = s.id !== 'tab-' + name; });
  loadTab();
}
function loadTab() {
  const run = { overview: loadOverview, reports: loadReports, users: () => {}, bans: loadBans, messages: loadMessages, activity: loadActivity }[tab];
  Promise.resolve(run()).catch((e) => console.warn(e.message));
}

// ---------- overview (refreshes every 5 seconds) ----------
async function loadOverview() {
  const d = await api('live');
  lastOverview = d;
  const h = new Date().getHours();
  $('greet').textContent = (h < 5 ? 'Good night' : h < 12 ? 'Good morning' : h < 18 ? 'Good afternoon' : 'Good evening') + ', Admin.';
  $('updated').textContent = '· Updated ' + new Date(d.now).toLocaleTimeString();
  const k = $('kpis'); k.replaceChildren();
  const tiles = [
    ['◉', 'Online now', d.usersOnline, `${d.connections} open connections`],
    ['☏', 'Calls right now', d.activeCalls, 'voice and text'],
    ['⇄', 'Waiting for a match', d.waiting.voice + d.waiting.text, `${d.waiting.voice} voice · ${d.waiting.text} text`],
    ['⚑', 'Open reports', d.openReports, d.openReports ? 'need a look' : 'all clear', d.openReports > 0],
    ['⊘', 'Active bans', d.activeBans, 'right now'],
    ['＋', 'New accounts today', d.newToday, 'since midnight (UTC)'],
    ['▲', 'Peak online today', d.peakToday, 'most at once'],
    ['♙', 'Accounts in total', d.members, 'all time'],
  ];
  for (const [ico, label, v, sub, alert] of tiles) {
    const t = el('div', null, 'kpi' + (alert ? ' alert' : ''));
    const top = el('div', null, 'kpi-top'); top.append(el('span', label), el('span', ico, 'kpi-ico'));
    t.append(top, el('div', String(v), 'v'));
    if (sub) t.append(el('div', sub, 'l'));
    k.append(t);
  }
  const H = d.health, items = [
    [H.database.persistent ? 'ok' : 'bad', 'Database', H.database.persistent ? `Postgres connected (${H.database.ms} ms)` : 'Temporary file only. Accounts, reports and bans are wiped when the server restarts. Set DATABASE_URL.'],
    [H.botCheck.ok ? 'ok' : 'warn', 'Bot check (Cloudflare)', H.botCheck.ok ? 'Real keys active' : 'Test keys: everyone passes. Set TURNSTILE_SITE_KEY and TURNSTILE_SECRET.'],
    [H.aiModeration.ok ? 'ok' : 'warn', 'AI moderation', H.aiModeration.ok ? 'On' : 'Off (word filter only). Set ANTHROPIC_API_KEY.'],
    [H.callRelay.ok ? 'ok' : 'warn', 'Call relay (hides IP addresses)', H.callRelay.ok ? 'On' : 'Off: strangers can see each other\'s IP in calls. Set TURN_URL.'],
    [H.legalInfo.ok ? 'ok' : 'warn', 'Legal details', H.legalInfo.ok ? 'Operator, email and country set' : 'Set OPERATOR_NAME, CONTACT_EMAIL and OPERATOR_COUNTRY.'],
  ];
  const ul = $('health'); ul.replaceChildren();
  for (const [st, name, text] of items) {
    const li = el('li', null, st);
    li.append(el('i', st === 'ok' ? '✓' : st === 'warn' ? '!' : '✕', 'ico'));
    const box = el('div'); box.append(el('b', name + (st === 'ok' ? ' — working' : st === 'warn' ? ' — needs setup' : ' — problem')), el('span', text));
    li.append(box); ul.append(li);
  }
  const f = $('server'); f.replaceChildren();
  for (const [a, b] of [['Up for', dur(d.uptime)], ['Memory', d.memoryMb + ' MB'], ['Database', d.health.database.kind], ['Checked', new Date(d.now).toLocaleTimeString()]]) f.append(el('dt', a), el('dd', b));
  const tb = $('sessions'); tb.replaceChildren();
  if (!d.sessions.length) emptyRow(tb, 5, 'No calls right now.');
  for (const s of d.sessions) {
    const tr = el('tr');
    const users = { [s.a.id]: { avatar: s.a.avatar, username: s.a.nick, ip: s.a.ip }, [s.b.id]: { avatar: s.b.avatar, username: s.b.nick, ip: s.b.ip } };
    const act = el('td'); const box = el('div', null, 'actions');
    box.append(btn('End call', () => endCall(s.a.id)));
    act.append(box);
    tr.append(el('td', (s.mode === 'voice' ? 'Voice' : 'Text') + (s.kind === 'friend' ? ' · friends' : '')), el('td'), el('td'), el('td', ago(s.since)), act);
    tr.children[1].append(whoLink(users, s.a.id)); tr.children[2].append(whoLink(users, s.b.id));
    tb.append(tr);
  }
}

// ---------- reports ----------
$('reportFilter').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  reportFilter = b.dataset.f;
  [...$('reportFilter').children].forEach((x) => x.classList.toggle('on', x === b));
  loadReports();
});
async function loadReports() {
  const d = await api('overview');
  const banned = new Map(d.bans.map((b) => [b.user_id, b]));
  const online = new Set(d.online);
  const list = d.reports.filter((r) => reportFilter === 'all' || (r.status || 'open') === reportFilter);
  const tb = $('reports'); tb.replaceChildren();
  if (!list.length) emptyRow(tb, 6, reportFilter === 'open' ? 'No open reports. All clear.' : 'Nothing here.');
  for (const r of list) {
    const st = r.status || 'open';
    const tr = el('tr');
    const target = el('td'); target.append(whoLink(d.users, r.reported));
    if (online.has(r.reported)) target.append(el('span', 'online', 'tag on'), ' ');
    if (banned.has(r.reported)) target.append(el('span', 'banned', 'tag ban'));
    const reason = el('td'); reason.append(el('span', r.reason, 'tag' + (r.reason === 'threats' || r.reason === 'underage' ? ' high' : '')));
    if (st !== 'open') reason.append(' ', el('span', st, 'tag done'));
    const det = el('td');
    if (r.context) { const dd = el('details'); dd.append(el('summary', 'Show messages'), el('pre', r.context)); det.append(dd); } else det.append(el('span', '—', 'muted'));
    const act = el('td'); const box = el('div', null, 'actions');
    if (banned.has(r.reported)) box.append(btn('Unban', () => unban(r.reported)));
    else box.append(btn('Ban 1 day', () => ban(r.reported, 1)), btn('Ban 7 days', () => ban(r.reported, 7)), btn('Ban for good', () => ban(r.reported, 3650), 'red'));
    if (st === 'open') box.append(btn('Mark handled', () => setStatus(r.id, 'handled')), btn('Dismiss', () => setStatus(r.id, 'dismissed')));
    else box.append(btn('Reopen', () => setStatus(r.id, 'open')));
    act.append(box);
    const by = el('td'); by.append(whoLink(d.users, r.reporter));
    tr.append(el('td', when(r.ts)), target, reason, by, det, act);
    tb.append(tr);
  }
}

// ---------- users ----------
$('userForm').addEventListener('submit', (e) => { e.preventDefault(); openUser($('userQ').value); });
function openUser(q) {
  q = String(q || '').trim(); if (!q) return;
  $('userQ').value = q;
  if (tab !== 'users') showTab('users');
  loadUser(q);
}
async function loadUser(q) {
  $('userErr').textContent = '';
  let d;
  try { d = await api('user?q=' + encodeURIComponent(q)); } catch (e) { $('userErr').textContent = e.message; $('userView').replaceChildren(); return; }
  if (d.ip) return showIp(d);
  const u = d.user, again = () => loadUser(u.id);
  const wrap = el('div', null, 'profile');

  const left = el('div', null, 'card');
  const top = el('div', null, 'row');
  top.append(el('div', u.avatar || '🙂', 'big'));
  const nm = el('div'); nm.append(el('div', u.username ? '@' + u.username : 'No username', 'name'), el('div', u.id, 'id')); top.append(nm);
  left.append(top);
  const status = el('p');
  status.append(el('span', d.online ? 'online' : 'offline', 'tag' + (d.online ? ' on' : '')), ' ');
  if (d.inCall) status.append(el('span', `in a ${d.inCall.mode} call for ${ago(d.inCall.since)}`, 'tag'), ' ');
  else if (d.searching) status.append(el('span', 'searching', 'tag'), ' ');
  if (d.ban) status.append(el('span', 'banned until ' + when(d.ban.until), 'tag ban'));
  left.append(status);
  const f = el('dl', null, 'facts');
  for (const [a, b] of [['Joined', when(u.createdAt)], ['Last seen', d.online ? 'now' : when(u.lastSeen)], ['Accepted Terms', u.termsAt ? when(u.termsAt) + ' (v' + u.termsVersion + ')' : 'not yet'],
    ['Country', u.country || '—'], ['Bio', u.bio || '—'], ['Friends', String(d.friends)], ['Reports about them', String(d.reports.length)], ['Reports they made', String(d.reportsMade)]]) f.append(el('dt', a), el('dd', b));
  left.append(f);
  if (d.ban) left.append(el('p', 'Ban reason: ' + (d.ban.reason || '—'), 'muted'));

  // IP addresses this account connected from, newest first.
  left.append(el('h3', 'IP addresses'));
  if (!d.ips.length) left.append(el('p', 'None recorded yet (recording started with this update).', 'muted'));
  else {
    const t = el('table', null, 'mini'), tb = el('tbody');
    for (const r of d.ips) {
      const tr = el('tr'), c1 = el('td');
      c1.append(ipLink(r.ip)); if (r.now) c1.append(' ', el('span', 'now', 'tag on'));
      tr.append(c1, el('td', 'first ' + when(r.first), 'muted'), el('td', 'last ' + when(r.last), 'muted'));
      tb.append(tr);
    }
    t.append(tb); const s = el('div', null, 'scroll'); s.append(t); left.append(s);
  }
  if (d.sameIp.length) {
    left.append(el('h3', 'Other accounts on the same IP'));
    left.append(el('p', 'Could be the same person with a second account, or just people sharing a home, school or mobile network.', 'muted small'));
    left.append(accountList(d.sameIp, true));
  }

  const right = el('div', null, 'card');
  right.append(el('h3', 'Actions'));
  const box = el('div', null, 'actions');
  if (d.inCall) box.append(btn('End current call', () => endCall(u.id, again)));
  if (d.online) box.append(btn('Disconnect now', () => disconnect(u.id, again)));
  if (d.ban) box.append(btn('Lift ban', () => unban(u.id, again)));
  else box.append(btn('Ban 1 day', () => ban(u.id, 1, again)), btn('Ban 7 days', () => ban(u.id, 7, again)), btn('Ban for good', () => ban(u.id, 3650, again), 'red'));
  box.append(btn('Delete account', () => deleteUser(u.id), 'red'));
  right.append(box);
  right.append(el('h3', 'Reports about this account'));
  if (!d.reports.length) right.append(el('p', 'None.', 'muted'));
  for (const r of d.reports.slice(0, 30)) {
    const item = el('details');
    item.append(el('summary', `${when(r.ts)} · ${r.reason}${r.status && r.status !== 'open' ? ' · ' + r.status : ''}`));
    if (r.context) item.append(el('pre', r.context));
    right.append(item);
  }
  wrap.append(left, right);
  $('userView').replaceChildren(wrap);
}

// A list of accounts with online / banned tags (each opens the account).
function accountList(list, showIp) {
  const ul = el('ul', null, 'acc-list');
  for (const a of list) {
    const li = el('li');
    li.append(btn((a.avatar ? a.avatar + ' ' : '') + (a.username ? '@' + a.username : 'account'), () => openUser(a.id), 'who'), ' ', el('span', a.id, 'id'));
    if (showIp && a.ip) li.append(' ', el('span', 'via ' + a.ip, 'id'));
    if (a.online) li.append(' ', el('span', 'online', 'tag on'));
    if (a.banned) li.append(' ', el('span', 'banned', 'tag ban'));
    ul.append(li);
  }
  return ul;
}
// Searching an IP address: every account that connected from it.
function showIp(d) {
  const card = el('div', null, 'card');
  card.append(el('h3', `IP ${d.ip} · ${d.accounts.length} account${d.accounts.length === 1 ? '' : 's'}`));
  card.append(el('p', 'Several accounts can mean one person with extra accounts, or many people on the same home, school or mobile network.', 'muted small'));
  card.append(accountList(d.accounts, false));
  $('userView').replaceChildren(card);
}

// ---------- bans & messages ----------
async function loadBans() {
  const d = await api('overview');
  const tb = $('bans'); tb.replaceChildren();
  if (!d.bans.length) emptyRow(tb, 4, 'No active bans.');
  for (const b of d.bans) {
    const tr = el('tr'); const who = el('td'); who.append(whoLink(d.users, b.user_id));
    const c = el('td'); c.append(btn('Unban', () => unban(b.user_id)));
    tr.append(who, el('td', when(b.until)), el('td', b.reason || ''), c); tb.append(tr);
  }
}
async function loadMessages() {
  const d = await api('overview');
  const tb = $('contacts'); tb.replaceChildren();
  if (!d.contacts.length) emptyRow(tb, 4, 'No messages.');
  for (const c of d.contacts) {
    const tr = el('tr'); const from = el('td'); from.append(el('div', c.name || '(no name)'));
    if (c.email) { const a = el('a', c.email); a.href = 'mailto:' + c.email; from.append(a); }
    const msg = el('td'); msg.append(el('pre', c.message));
    const topic = el('td'); topic.append(el('span', c.topic, 'tag' + (c.topic === 'safety' ? ' high' : '')));
    tr.append(el('td', when(c.ts)), topic, from, msg); tb.append(tr);
  }
}

// ---------- activity charts ----------
// One small chart per measure (single series each, so the title names it — no legend needed).
const CHARTS = [
  ['calls', 'Calls started', '#8b4a8f', 'calls'],
  ['new_users', 'New accounts', '#8b4a8f', 'new accounts'],
  ['peak_online', 'Peak people online', '#8b4a8f', 'people at peak'],
  ['reports', 'Reports', '#c2410c', 'reports'],
  ['bans', 'Bans', '#c2410c', 'bans'],
  ['voice', 'Voice calls', '#8b4a8f', 'voice calls'],
];
let statsRows = [];
$('rangeFilter').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  rangeDays = Number(b.dataset.d);
  [...$('rangeFilter').children].forEach((x) => x.classList.toggle('on', x === b));
  loadActivity();
});
async function loadActivity() {
  const d = await api('stats?days=' + rangeDays);
  const byDay = new Map(d.rows.map((r) => [r.day, r]));
  statsRows = [];
  for (let i = rangeDays - 1; i >= 0; i--) {
    const day = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10);
    const r = byDay.get(day) || {};
    statsRows.push({ day, calls: +r.calls || 0, voice: +r.voice || 0, text_chats: +r.text_chats || 0, reports: +r.reports || 0, bans: +r.bans || 0, new_users: +r.new_users || 0, peak_online: +r.peak_online || 0 });
  }
  $('statsNote').textContent = 'Days are in UTC. Counting started when this dashboard was installed' + (lastOverview && !lastOverview.health.database.persistent ? '; without a database the numbers reset when the server restarts.' : '.');
  drawCharts(); drawTable();
}
function drawCharts() {
  const box = $('charts'); box.replaceChildren();
  for (const [field, title, color, unit] of CHARTS) {
    const card = el('div', null, 'chart');
    const total = statsRows.reduce((a, r) => a + r[field], 0);
    const max = Math.max(...statsRows.map((r) => r[field]));
    card.append(el('h3', title), el('div', field === 'peak_online' ? `Highest: ${max}` : `${total} in ${rangeDays} days`, 'sum'));
    box.append(card);
    card.append(barChart(statsRows.map((r) => ({ day: r.day, v: r[field] })), color, unit, card));
  }
}
function niceMax(m) { if (m <= 4) return 4; const p = Math.pow(10, Math.floor(Math.log10(m))); for (const k of [1, 2, 2.5, 5, 10]) if (k * p >= m) return k * p; return 10 * p; }
function barChart(data, color, unit, card) {
  const NS = 'http://www.w3.org/2000/svg';
  const W = Math.max(260, card.clientWidth - 32), H = 170, L = 34, B = 22, T = 6;
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`); svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${unit} per day, last ${data.length} days`);
  const mk = (tag, attrs, parent) => { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); (parent || svg).append(n); return n; };
  const top = niceMax(Math.max(...data.map((d) => d.v)));
  const y = (v) => T + (H - B - T) * (1 - v / top);
  const grid = mk('g', { class: 'grid' }), axis = mk('g', { class: 'axis' });
  for (const v of [0, top / 2, top]) {
    mk('line', { x1: L, x2: W, y1: y(v), y2: y(v) }, grid);
    const t = mk('text', { x: L - 6, y: y(v) + 4, 'text-anchor': 'end' }, axis); t.textContent = Number.isInteger(v) ? v : v.toFixed(1);
  }
  const step = (W - L) / data.length, bw = Math.max(2, step - 2); // 2px gap between bars
  const label = (day) => new Date(day + 'T00:00:00Z').toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  const every = Math.ceil(data.length / 6);
  data.forEach((d, i) => {
    const x = L + i * step + 1, h = (H - B) - y(d.v);
    if ((data.length - 1 - i) % every === 0) { const t = mk('text', { x: x + bw / 2, y: H - 6, 'text-anchor': 'middle' }, axis); t.textContent = label(d.day); }
    let bar = null;
    if (d.v > 0) {
      const r = Math.min(4, bw / 2, h); // rounded top, flat on the baseline
      const b = H - B;
      bar = mk('path', { class: 'bar', fill: color, d: `M${x},${b} V${b - h + r} Q${x},${b - h} ${x + r},${b - h} H${x + bw - r} Q${x + bw},${b - h} ${x + bw},${b - h + r} V${b} Z` });
    }
    const hit = mk('rect', { class: 'hit', x: L + i * step, y: T, width: step, height: H - B - T }); // hit target bigger than the bar
    const show = (e) => { if (bar) bar.classList.add('hl'); tip(`${label(d.day)} · ${d.v} ${unit}`, e); };
    hit.addEventListener('mousemove', show); hit.addEventListener('mouseenter', show);
    hit.addEventListener('mouseleave', () => { if (bar) bar.classList.remove('hl'); $('tip').hidden = true; });
  });
  return svg;
}
function tip(text, e) { const t = $('tip'); t.textContent = text; t.hidden = false; t.style.left = (e.clientX + 12) + 'px'; t.style.top = (e.clientY - 34) + 'px'; }
function drawTable() {
  const box = $('statsTable'); box.replaceChildren();
  const table = el('table'), thead = el('thead'), hr = el('tr');
  for (const h of ['Day', 'Calls', 'Voice', 'Text', 'New accounts', 'Peak online', 'Reports', 'Bans']) hr.append(el('th', h));
  thead.append(hr); table.append(thead);
  const tb = el('tbody');
  for (const r of [...statsRows].reverse()) { const tr = el('tr'); for (const v of [r.day, r.calls, r.voice, r.text_chats, r.new_users, r.peak_online, r.reports, r.bans]) tr.append(el('td', String(v))); tb.append(tr); }
  table.append(tb); const s = el('div', null, 'scroll'); s.append(table); box.append(s);
}
$('tableToggle').addEventListener('click', () => {
  const open = $('statsTable').hidden; $('statsTable').hidden = !open;
  $('tableToggle').setAttribute('aria-expanded', String(open)); $('tableToggle').textContent = open ? 'Hide table' : 'Show as table';
});
let resizeT; window.addEventListener('resize', () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (tab === 'activity' && statsRows.length) drawCharts(); }, 150); });

// ---------- badges, sign in/out, live refresh ----------
async function loadBadges() {
  try {
    const d = lastOverview && tab === 'overview' ? lastOverview : await api('live');
    $('badgeReports').hidden = !d.openReports; $('badgeReports').textContent = d.openReports;
    $('badgeBans').hidden = !d.activeBans; $('badgeBans').textContent = d.activeBans;
  } catch {}
}
function startLive() {
  clearInterval(liveTimer);
  liveTimer = setInterval(() => {
    if (document.hidden) return;
    if (tab === 'overview') loadOverview().then(loadBadges).catch(() => {});
    else loadBadges();
  }, 5000);
}
async function signIn() {
  $('err').textContent = '';
  try { await api('live'); } catch (e) { $('err').textContent = e.message; return; }
  $('login').hidden = true; $('app').hidden = false; $('logout').hidden = false; $('liveDot').hidden = false;
  showTab('overview'); loadBadges(); startLive();
}
function signOut(msg) {
  clearInterval(liveTimer); sessionStorage.removeItem('soa-admin-key'); key = '';
  $('login').hidden = false; $('app').hidden = true; $('logout').hidden = true; $('liveDot').hidden = true;
  $('key').value = ''; if (msg) $('err').textContent = msg;
}
$('loginForm').addEventListener('submit', (e) => { e.preventDefault(); key = $('key').value.trim(); sessionStorage.setItem('soa-admin-key', key); signIn(); });
$('logout').addEventListener('click', () => signOut());
if (key) signIn();
