/**
 * sandbox-server.js — отдельный полигон миниаппы
 * Своя БД, свой порт, не связан с продом.
 *
 * pm2: sandbox  PORT=3012
 * URL:  /lab  (через gateway)  или  http://127.0.0.1:3012/
 */
import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
process.env.TZ = process.env.TZ || 'Europe/Moscow';

const PORT = parseInt(process.env.SANDBOX_PORT || process.env.PORT || '3012', 10);
const ROOT = path.join(__dirname, '..');
const DB_PATH = process.env.SANDBOX_DB || path.join(ROOT, 'data', 'sandbox.db');
const GATE_PASS = String(process.env.SANDBOX_PASSWORD || '').trim(); // опционально вход на полигон
const SESSION_SECRET = process.env.SANDBOX_SESSION_SECRET || crypto.randomBytes(24).toString('hex');

fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const app = express();
app.use(express.json({ limit: '4mb' }));

let db;
async function getDb() {
  if (db) return db;
  db = await open({ filename: DB_PATH, driver: sqlite3.Database });
  await db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS users (
      user_id TEXT PRIMARY KEY,
      name TEXT,
      coins INTEGER DEFAULT 100,
      spins INTEGER DEFAULT 0,
      meta TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      last_seen TEXT
    );
    CREATE TABLE IF NOT EXISTS events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      event TEXT,
      meta TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  return db;
}

function signSession(userId) {
  const exp = Date.now() + 7 * 864e5;
  const payload = Buffer.from(JSON.stringify({ u: String(userId), e: exp })).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return payload + '.' + sig;
}
function readSession(token) {
  if (!token || !token.includes('.')) return null;
  const [payload, sig] = token.split('.');
  const expect = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  try {
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  } catch {
    return null;
  }
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data?.u || data.e < Date.now()) return null;
    return String(data.u);
  } catch {
    return null;
  }
}

function gate(req, res, next) {
  if (!GATE_PASS) return next();
  const given = String(req.headers['x-sandbox-pass'] || req.query.pass || '').trim();
  if (given && given === GATE_PASS) return next();
  // cookie after login form
  const c = (req.headers.cookie || '').match(/(?:^|;\s*)sb_gate=([^;]+)/);
  if (c && decodeURIComponent(c[1]) === GATE_PASS) return next();
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'sandbox_gate', message: 'Нужен SANDBOX_PASSWORD' });
  }
  return res.type('html').send(gateHtml());
}

function authUser(req) {
  const h = req.headers['x-sandbox-session'];
  const c = (req.headers.cookie || '').match(/(?:^|;\s*)sb_sess=([^;]+)/);
  return readSession(h || (c ? decodeURIComponent(c[1]) : ''));
}

function requireUser(req, res, next) {
  const uid = authUser(req);
  if (!uid) return res.status(401).json({ error: 'need_max_id' });
  req.sandboxUserId = uid;
  next();
}

function gateHtml() {
  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lab gate</title><style>
body{font-family:system-ui;background:#0b1020;color:#e8eefc;display:grid;place-items:center;min-height:100vh;margin:0}
box{background:#151b2e;padding:28px;border-radius:16px;border:1px solid #2a3555;width:min(360px,92vw)}
input,button{width:100%;padding:12px;margin-top:10px;border-radius:10px;border:1px solid #334;background:#0b1020;color:#fff;font:inherit}
button{background:#7c3aed;border:none;font-weight:700;cursor:pointer}
</style></head><body><box>
<h2>🧪 Lab</h2><p style="opacity:.7;font-size:14px">Служебный полигон. Студентам сюда не надо.</p>
<input id="p" type="password" placeholder="SANDBOX_PASSWORD">
<button onclick="document.cookie='sb_gate='+encodeURIComponent(document.getElementById('p').value)+';path=/lab;max-age=604800';location.reload()">Войти</button>
</box></body></html>`;
}

const uiHtml = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>Lab · sandbox</title>
<link href="https://fonts.googleapis.com/css2?family=Nunito:wght@400;700;800&family=JetBrains+Mono:wght@500&display=swap" rel="stylesheet">
<style>
:root{--bg:#0b1020;--card:#151b2e;--line:#2a3555;--txt:#e8eefc;--mut:#8b9bb8;--acc:#a78bfa;--ok:#34d399;--warn:#fbbf24}
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:Nunito,sans-serif;background:var(--bg);color:var(--txt);min-height:100vh;padding:16px}
.wrap{max-width:720px;margin:0 auto}
.bar{background:linear-gradient(90deg,#7c3aed,#db2777);padding:10px 14px;border-radius:12px;font-weight:800;margin-bottom:14px;font-size:13px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;margin-bottom:12px}
h1{font-size:20px;margin-bottom:6px} h2{font-size:14px;color:var(--acc);margin-bottom:10px}
.mut{color:var(--mut);font-size:13px}
input,button,textarea,select{font:inherit;border-radius:10px;border:1px solid var(--line);background:#0b1020;color:var(--txt);padding:10px 12px}
button{background:#7c3aed;border:none;font-weight:800;cursor:pointer}
button.ghost{background:transparent;border:1px solid var(--line);color:var(--mut)}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.mono{font-family:JetBrains Mono,monospace;font-size:12px}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:10px}
@media(max-width:600px){.grid{grid-template-columns:1fr}}
#log{max-height:220px;overflow:auto;white-space:pre-wrap;font-family:JetBrains Mono,monospace;font-size:11px;background:#0b1020;border-radius:10px;padding:10px;border:1px solid var(--line)}
.pill{display:inline-block;padding:4px 10px;border-radius:999px;background:#1e293b;font-size:12px;margin-right:6px}
</style>
</head>
<body>
<div class="wrap">
  <div class="bar">🧪 SANDBOX LAB · отдельный процесс · отдельная БД · не прод</div>

  <div class="card" id="loginCard">
    <h1>Вход по MAX id</h1>
    <p class="mut">Авторизация полигона: любой числовой MAX user id. Профиль создаётся в sandbox.db.</p>
    <div class="row" style="margin-top:10px">
      <input id="maxId" placeholder="MAX user_id" style="flex:1;min-width:160px">
      <input id="name" placeholder="Имя (необязательно)" style="flex:1;min-width:160px">
      <button onclick="login()">Войти</button>
    </div>
  </div>

  <div id="app" style="display:none">
    <div class="card">
      <div class="row" style="justify-content:space-between">
        <div>
          <h1 id="hello">—</h1>
          <div class="mut mono" id="uidLine"></div>
        </div>
        <button class="ghost" onclick="logout()">Выйти</button>
      </div>
      <div style="margin-top:12px" class="row">
        <span class="pill">🪙 <b id="coins">0</b> АК</span>
        <span class="pill">🎰 спинов: <b id="spins">0</b></span>
      </div>
    </div>

    <div class="grid">
      <div class="card">
        <h2>Быстрые действия</h2>
        <div class="row">
          <button onclick="addCoins(10)">+10 АК</button>
          <button onclick="addCoins(100)">+100 АК</button>
          <button onclick="spin()">Крутить (тест)</button>
          <button class="ghost" onclick="me()">Refresh</button>
        </div>
      </div>
      <div class="card">
        <h2>KV / эксперименты</h2>
        <div class="row">
          <input id="kvKey" placeholder="key" style="flex:1">
          <input id="kvVal" placeholder="value" style="flex:1">
        </div>
        <div class="row" style="margin-top:8px">
          <button onclick="kvSet()">set</button>
          <button class="ghost" onclick="kvGet()">get</button>
        </div>
        <pre class="mono" id="kvOut" style="margin-top:8px;color:var(--mut)"></pre>
      </div>
    </div>

    <div class="card">
      <h2>События (эта БД)</h2>
      <div id="log">—</div>
    </div>

    <div class="card">
      <h2>Опасная зона</h2>
      <p class="mut">Только sandbox.db, прод не трогает.</p>
      <button class="ghost" style="margin-top:8px;border-color:#f43f5e;color:#fb7185" onclick="wipe()">Очистить моего юзера</button>
    </div>
  </div>
</div>
<script>
const API = location.pathname.startsWith('/lab') ? '/lab/api' : '/api';
let session = localStorage.getItem('sb_sess') || '';

function headers() {
  const h = { 'Content-Type': 'application/json' };
  if (session) h['X-Sandbox-Session'] = session;
  return h;
}
async function api(path, opts={}) {
  const r = await fetch(API + path, { ...opts, headers: { ...headers(), ...(opts.headers||{}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || j.message || ('HTTP '+r.status));
  return j;
}
function showApp(on) {
  document.getElementById('loginCard').style.display = on ? 'none' : 'block';
  document.getElementById('app').style.display = on ? 'block' : 'none';
}
async function login() {
  const userId = document.getElementById('maxId').value.trim();
  const name = document.getElementById('name').value.trim();
  if (!userId) return alert('Введи MAX id');
  try {
    const j = await api('/auth', { method:'POST', body: JSON.stringify({ userId, name }) });
    session = j.session;
    localStorage.setItem('sb_sess', session);
    document.cookie = 'sb_sess=' + encodeURIComponent(session) + ';path=/;max-age=604800';
    await me();
  } catch (e) { alert(e.message); }
}
function logout() {
  session = '';
  localStorage.removeItem('sb_sess');
  document.cookie = 'sb_sess=;path=/;max-age=0';
  showApp(false);
}
async function me() {
  const j = await api('/me');
  showApp(true);
  document.getElementById('hello').textContent = j.name || ('User '+j.user_id);
  document.getElementById('uidLine').textContent = 'max id: ' + j.user_id;
  document.getElementById('coins').textContent = j.coins;
  document.getElementById('spins').textContent = j.spins;
  const ev = (j.events || []).map(e => (e.created_at||'') + '  ' + e.event + (e.meta? '  '+e.meta:'')).join('\\n');
  document.getElementById('log').textContent = ev || '(пусто)';
}
async function addCoins(n) {
  await api('/coins', { method:'POST', body: JSON.stringify({ amount: n }) });
  await me();
}
async function spin() {
  const j = await api('/spin', { method:'POST', body: '{}' });
  alert('Выпало: ' + j.prize + ' (' + j.delta + ' АК)');
  await me();
}
async function kvSet() {
  const key = document.getElementById('kvKey').value.trim();
  const value = document.getElementById('kvVal').value;
  await api('/kv', { method:'POST', body: JSON.stringify({ key, value }) });
  document.getElementById('kvOut').textContent = 'set ' + key;
}
async function kvGet() {
  const key = document.getElementById('kvKey').value.trim();
  const j = await api('/kv?key=' + encodeURIComponent(key));
  document.getElementById('kvOut').textContent = JSON.stringify(j, null, 2);
}
async function wipe() {
  if (!confirm('Удалить только твоего юзера в sandbox.db?')) return;
  await api('/wipe-me', { method:'POST', body: '{}' });
  logout();
}
if (session) me().catch(() => logout());
</script>
</body>
</html>`;

app.use(gate);

app.get(['/', '/lab', '/lab/'], (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.type('html').send(uiHtml);
});

app.post(['/api/auth', '/lab/api/auth'], async (req, res) => {
  try {
    const userId = String(req.body?.userId || req.body?.user_id || '').trim();
    if (!/^\d{3,20}$/.test(userId)) {
      return res.status(400).json({ error: 'userId must be numeric MAX id' });
    }
    const name = String(req.body?.name || '').trim() || ('Lab ' + userId);
    const database = await getDb();
    const existing = await database.get('SELECT * FROM users WHERE user_id = ?', userId);
    if (!existing) {
      await database.run(
        'INSERT INTO users (user_id, name, coins, spins, last_seen) VALUES (?, ?, 100, 0, datetime(\'now\'))',
        userId, name
      );
    } else {
      await database.run(
        'UPDATE users SET name = COALESCE(?, name), last_seen = datetime(\'now\') WHERE user_id = ?',
        name, userId
      );
    }
    await database.run(
      'INSERT INTO events (user_id, event, meta) VALUES (?, ?, ?)',
      userId, 'auth', name
    );
    const session = signSession(userId);
    res.json({ ok: true, session, userId });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get(['/api/me', '/lab/api/me'], requireUser, async (req, res) => {
  const database = await getDb();
  const u = await database.get('SELECT * FROM users WHERE user_id = ?', req.sandboxUserId);
  if (!u) return res.status(404).json({ error: 'user not found' });
  const events = await database.all(
    'SELECT event, meta, created_at FROM events WHERE user_id = ? ORDER BY id DESC LIMIT 30',
    req.sandboxUserId
  );
  res.json({
    user_id: u.user_id,
    name: u.name,
    coins: u.coins,
    spins: u.spins,
    events,
    db: path.basename(DB_PATH),
  });
});

app.post(['/api/coins', '/lab/api/coins'], requireUser, async (req, res) => {
  const amount = parseInt(req.body?.amount, 10) || 0;
  const database = await getDb();
  await database.run('UPDATE users SET coins = COALESCE(coins,0) + ? WHERE user_id = ?', amount, req.sandboxUserId);
  await database.run('INSERT INTO events (user_id, event, meta) VALUES (?, ?, ?)', req.sandboxUserId, 'coins', String(amount));
  const u = await database.get('SELECT coins FROM users WHERE user_id = ?', req.sandboxUserId);
  res.json({ coins: u?.coins || 0 });
});

app.post(['/api/spin', '/lab/api/spin'], requireUser, async (req, res) => {
  const prizes = [
    { name: 'Пусто', delta: 0 },
    { name: '+5 АК', delta: 5 },
    { name: '+15 АК', delta: 15 },
    { name: '+50 АК', delta: 50 },
    { name: 'Минус 5', delta: -5 },
  ];
  const prize = prizes[Math.floor(Math.random() * prizes.length)];
  const database = await getDb();
  await database.run(
    'UPDATE users SET coins = MAX(0, COALESCE(coins,0) + ?), spins = COALESCE(spins,0) + 1 WHERE user_id = ?',
    prize.delta, req.sandboxUserId
  );
  await database.run(
    'INSERT INTO events (user_id, event, meta) VALUES (?, ?, ?)',
    req.sandboxUserId, 'spin', prize.name
  );
  res.json({ prize: prize.name, delta: prize.delta });
});

app.post(['/api/kv', '/lab/api/kv'], requireUser, async (req, res) => {
  const key = String(req.body?.key || '').trim();
  if (!key) return res.status(400).json({ error: 'key required' });
  const database = await getDb();
  await database.run(
    'INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    key, String(req.body?.value ?? '')
  );
  res.json({ ok: true, key });
});

app.get(['/api/kv', '/lab/api/kv'], requireUser, async (req, res) => {
  const key = String(req.query.key || '').trim();
  const database = await getDb();
  if (!key) {
    const all = await database.all('SELECT key, value FROM kv LIMIT 50');
    return res.json({ items: all });
  }
  const row = await database.get('SELECT key, value FROM kv WHERE key = ?', key);
  res.json(row || { key, value: null });
});

app.post(['/api/wipe-me', '/lab/api/wipe-me'], requireUser, async (req, res) => {
  const database = await getDb();
  await database.run('DELETE FROM events WHERE user_id = ?', req.sandboxUserId);
  await database.run('DELETE FROM users WHERE user_id = ?', req.sandboxUserId);
  res.json({ ok: true });
});

app.get(['/api/health', '/lab/api/health'], async (req, res) => {
  res.json({
    ok: true,
    service: 'sandbox',
    port: PORT,
    db: DB_PATH,
    tz: process.env.TZ,
    gate: !!GATE_PASS,
  });
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`[sandbox] http://127.0.0.1:${PORT}/  db=${DB_PATH}`);
});
