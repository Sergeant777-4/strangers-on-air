// Admin page: review reports, ban/unban accounts, read contact messages.
// All text from users is inserted with textContent (never as HTML).
const $ = (id) => document.getElementById(id);
let key = sessionStorage.getItem('soa-admin-key') || '';

function el(tag, text, cls) { const n = document.createElement(tag); if (text != null) n.textContent = text; if (cls) n.className = cls; return n; }
const when = (ts) => new Date(Number(ts)).toLocaleString();

async function api(path, body) {
  const r = await fetch('/admin/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || 'Request failed (' + r.status + ')');
  return data;
}

function who(users, id) {
  if (!id || id === 'deleted-account') return 'deleted account';
  const u = users[id];
  return (u && u.username ? '@' + u.username + ' ' : '') + (u && u.avatar ? u.avatar + ' ' : '') + id;
}

async function ban(userId, days) {
  const reason = prompt(`Ban ${userId} for ${days >= 3650 ? 'good (permanent)' : days + ' day(s)'}.\nReason (saved with the ban):`, 'Broke the rules');
  if (reason === null) return;
  await api('ban', { userId, days, reason });
  load();
}
async function unban(userId) {
  if (!confirm('Lift the ban on ' + userId + '?')) return;
  await api('unban', { userId });
  load();
}

async function load() {
  let d;
  try { d = await api('overview'); } catch (e) { $('err').textContent = e.message; showLogin(); return; }
  $('login').hidden = true; $('app').hidden = false; $('refresh').hidden = false; $('logout').hidden = false;
  const banned = new Map(d.bans.map((b) => [b.user_id, b]));
  const online = new Set(d.online);

  const stats = $('stats'); stats.replaceChildren();
  const day = Date.now() - 86400000;
  for (const [label, n] of [['Reports (24h)', d.reports.filter((r) => Number(r.ts) > day).length], ['Reports shown', d.reports.length], ['Active bans', d.bans.length], ['Accounts online', d.online.length], ['Contact messages', d.contacts.length]]) {
    const s = el('div'); s.append(el('b', String(n)), el('span', label, 'muted')); stats.append(s);
  }

  const tb = $('reports'); tb.replaceChildren();
  if (!d.reports.length) { const tr = el('tr'); const td = el('td', 'No reports yet.', 'muted'); td.colSpan = 6; tr.append(td); tb.append(tr); }
  for (const r of d.reports) {
    const tr = el('tr');
    const target = el('td'); target.append(el('div', who(d.users, r.reported)));
    if (online.has(r.reported)) target.append(el('span', 'online', 'tag on'), ' ');
    if (banned.has(r.reported)) target.append(el('span', 'banned until ' + when(banned.get(r.reported).until), 'tag ban'));
    const reason = el('td'); reason.append(el('span', r.reason, 'tag' + (r.reason === 'threats' || r.reason === 'underage' ? ' high' : '')));
    const det = el('td');
    if (r.context) { const dd = el('details'); dd.append(el('summary', 'Show messages'), el('pre', r.context)); det.append(dd); } else det.append(el('span', '—', 'muted'));
    const act = el('td'); const box = el('div', null, 'actions');
    if (banned.has(r.reported)) { const b = el('button', 'Unban'); b.onclick = () => unban(r.reported); box.append(b); }
    else {
      for (const [label, days, cls] of [['Ban 1 day', 1], ['Ban 7 days', 7], ['Ban for good', 3650, 'red']]) {
        const b = el('button', label, cls); b.onclick = () => ban(r.reported, days); box.append(b);
      }
    }
    act.append(box);
    tr.append(el('td', when(r.ts)), target, reason, el('td', who(d.users, r.reporter)), det, act);
    tb.append(tr);
  }

  const bb = $('bans'); bb.replaceChildren();
  if (!d.bans.length) { const tr = el('tr'); const td = el('td', 'No active bans.', 'muted'); td.colSpan = 4; tr.append(td); bb.append(tr); }
  for (const b of d.bans) {
    const tr = el('tr'); const btn = el('button', 'Unban'); btn.onclick = () => unban(b.user_id);
    const c = el('td'); c.append(btn);
    tr.append(el('td', who(d.users, b.user_id)), el('td', when(b.until)), el('td', b.reason || ''), c);
    bb.append(tr);
  }

  const cb = $('contacts'); cb.replaceChildren();
  if (!d.contacts.length) { const tr = el('tr'); const td = el('td', 'No messages.', 'muted'); td.colSpan = 4; tr.append(td); cb.append(tr); }
  for (const c of d.contacts) {
    const tr = el('tr');
    const from = el('td'); from.append(el('div', c.name || '(no name)'));
    if (c.email) { const a = el('a', c.email); a.href = 'mailto:' + c.email; from.append(a); }
    const msg = el('td'); msg.append(el('pre', c.message));
    tr.append(el('td', when(c.ts)), el('td', c.topic, 'tag' + (c.topic === 'safety' ? ' high' : '')), from, msg);
    cb.append(tr);
  }
}

function showLogin() { $('login').hidden = false; $('app').hidden = true; $('refresh').hidden = true; $('logout').hidden = true; }
$('loginForm').addEventListener('submit', (e) => {
  e.preventDefault();
  key = $('key').value.trim(); $('err').textContent = '';
  sessionStorage.setItem('soa-admin-key', key);
  load();
});
$('refresh').addEventListener('click', load);
$('logout').addEventListener('click', () => { sessionStorage.removeItem('soa-admin-key'); key = ''; $('key').value = ''; showLogin(); });
if (key) load();
