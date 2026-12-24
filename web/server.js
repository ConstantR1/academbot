// web/server.js
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import crypto from 'crypto';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';
const execFileAsync = promisify(execFile);
import http from 'http';
import cron from 'node-cron';
import { config } from '../src/config.js';
import {
  initDatabase,
  getAppointments,
  saveAppointment,
  getDb,
  getAppointmentsByDate,
  getNextClientIdFromDB,
  isTimeSlotFree,
  updateUserData,
  getActiveDocuments,
  getIssuedDocuments,
  updateDocumentStatus,
  getAllScheduleReports,
  replyToScheduleReport
} from '../src/database.js';
import { sendMessage, logQueueEvent } from '../src/utils.js';
import { bot } from '../src/bot.js';
import { Chess } from './chess.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

// Время в логах и Date — по Москве (не UTC)
process.env.TZ = 'Europe/Moscow';


// Подхват .env (pm2 restart сам по себе НЕ обновляет env)
function loadDotEnvFile(file) {
  try {
    if (!fs.existsSync(file)) return;
    const raw = fs.readFileSync(file, "utf8");
    for (const line of raw.split("\n")) {
      const s = line.trim();
      if (!s || s.startsWith("#")) continue;
      const i = s.indexOf("=");
      if (i <= 0) continue;
      let k = s.slice(0, i).trim();
      let v = s.slice(i + 1).trim();
      if (v.length >= 2) {
        const a = v.charCodeAt(0);
        const b = v.charCodeAt(v.length - 1);
        // 34 = ", 39 = '
        if (a === b && (a === 34 || a === 39)) v = v.slice(1, -1);
      }
      if (process.env[k] === undefined || process.env[k] === "") process.env[k] = v;
    }
  } catch (e) {
    console.warn("[env] read", file, e.message);
  }
}
loadDotEnvFile(path.join(__dirname, ".env"));
loadDotEnvFile(path.join(__dirname, "..", ".env"));
loadDotEnvFile(path.join(process.cwd(), ".env"));
if (process.env.OPS_PASSWORD) {
  console.log("[env] OPS_PASSWORD loaded, len=", String(process.env.OPS_PASSWORD).length);
} else {
  console.warn("[env] OPS_PASSWORD missing (checked web/.env and ../.env)");
}

// ===== Пароль для конкретного окна =====
function getDeanPasswordForWindow(windowId) {
  // per-window only if windowId is a real number 1..9
  let specific = '';
  const wid = parseInt(windowId, 10);
  if (Number.isFinite(wid) && wid >= 1 && wid <= 9) {
    specific = process.env[`WEB_DEAN_PASSWORD_${wid}`] || '';
  }
  return normalizeSecret(
    specific ||
    process.env.WEB_DEAN_PASSWORD ||
    process.env.ADMIN_PASSWORD ||
    process.env.WEB_ADMIN_PASSWORD ||
    ''
  );
}

function getDeanPassword() {
  return normalizeSecret(
    process.env.WEB_DEAN_PASSWORD ||
    process.env.ADMIN_PASSWORD ||
    process.env.WEB_ADMIN_PASSWORD ||
    ''
  );
}

function passwordsMatch(given, expected) {
  const a = normalizeSecret(given);
  const b = normalizeSecret(expected);
  return !!(a && b && a === b);
}

/** Достать пароль из body/headers (конструктор шлёт по-разному) */
function extractDeanPassword(req) {
  const b = req.body || {};
  if (typeof b === 'string') return b;
  const nested = b.data || b.payload || b.body || {};
  return (
    b.password ??
    b.pass ??
    b.pwd ??
    b.deanPassword ??
    b.dean_password ??
    b.adminPassword ??
    b.admin_password ??
    nested.password ??
    nested.pass ??
    req.query?.password ??
    req.headers['x-admin-pass'] ??
    req.headers['x-admin-password'] ??
    req.headers['x-dean-pass'] ??
    ''
  );
}

function assertDeanPassword(req, windowId = null) {
  const given = extractDeanPassword(req);
  const expected = windowId != null ? getDeanPasswordForWindow(windowId) : getDeanPassword();
  // если задан per-window — пробуем ещё общий пароль (удобно для конструктора)
  if (passwordsMatch(given, expected)) return { ok: true, expected };
  if (windowId != null && passwordsMatch(given, getDeanPassword())) return { ok: true, expected: getDeanPassword() };
  return {
    ok: false,
    expected,
    givenLen: normalizeSecret(given).length,
    expectedLen: normalizeSecret(expected).length
  };
}

// ===== Проверка перерыва живой очереди =====
function isLiveQueueClosed() {
  const now = new Date();
  const timeVal = now.getHours() * 60 + now.getMinutes();
  if (timeVal >= 655 && timeVal < 660) return true; // 10:55 - 11:00
  if (timeVal >= 715 && timeVal < 780) return true; // 11:55 - 13:00
  return false;
}

// ===== Проверка API-ключа (для внешних запросов) =====
const apiKey = process.env.WEB_API_KEY;
if (!apiKey) console.warn('⚠️ WEB_API_KEY не задан – API справок недоступен');

function checkApiKey(req, res, next) {
  const providedKey = req.headers['x-api-key'];
  if (!apiKey || providedKey === apiKey) next();
  else res.status(401).json({ error: 'Неверный или отсутствующий API-ключ' });
}

// ===== Проверка пароля админа (для магазина и достижений) =====

// ===== Analytics helpers =====
const _openCooldown = new Map(); // userId -> ts last miniapp_open
const OPEN_COOLDOWN_MS = 10 * 60 * 1000; // 10 минут

async function trackEvent(userId, event, meta = null) {
  try {
    const database = getDb();
    await database.exec(`
        CREATE TABLE IF NOT EXISTS analytics_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER,
          event TEXT NOT NULL,
          meta TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        )
      `);
    await database.run(
      `INSERT INTO analytics_events (user_id, event, meta) VALUES (?, ?, ?)`,
      userId || null, event, meta ? JSON.stringify(meta) : null
    );
  } catch (e) { console.warn('trackEvent', e.message); }
}

async function trackMiniappOpenCooldown(userId) {
  if (!userId) return false;
  const now = Date.now();
  const prev = _openCooldown.get(userId) || 0;
  if (now - prev < OPEN_COOLDOWN_MS) return false;
  // доп. проверка по БД (на случай рестарта)
  try {
    const db = getDb();
    const row = await db.get(
      `SELECT created_at FROM analytics_events
       WHERE user_id = ? AND event = 'miniapp_open'
       ORDER BY id DESC LIMIT 1`,
      userId
    );
    if (row?.created_at) {
      const last = Date.parse(row.created_at.replace(' ', 'T') + 'Z');
      // SQLite datetime('now') is UTC
      if (!isNaN(last) && now - last < OPEN_COOLDOWN_MS) {
        _openCooldown.set(userId, last);
        return false;
      }
    }
  } catch (_) {}
  _openCooldown.set(userId, now);
  await trackEvent(userId, 'miniapp_open');
  return true;
}

/** Активность для графика онлайна (не чаще раз в 2 мин) */
const _presenceCooldown = new Map();
async function trackPresence(userId) {
  if (!userId) return;
  const now = Date.now();
  const prev = _presenceCooldown.get(userId) || 0;
  if (now - prev < 2 * 60 * 1000) return;
  _presenceCooldown.set(userId, now);
  await trackEvent(userId, 'miniapp_presence');
}

function miniappAnalyticsMiddleware(req, res, next) {
  try {
    // Открытия считаем ТОЛЬКО через POST /track-open (один заход).
    // Здесь — только presence для графика онлайна.
    const uid = parseInt(
      req.authUserId ||
      req.query?.user_id || req.body?.userId || req.body?.user_id || req.query?.userId,
      10
    );
    if (uid) {
      Promise.resolve()
        .then(() => trackPresence(uid))
        .catch(() => {});
    }
  } catch (_) {}
  next();
}



// Логируем почти любой заход в API миниаппы
function makeRefCode(userId) {
  // короткий код дружбы: AK + base36 от id (верхний регистр)
  const core = Math.abs(parseInt(userId) || 0).toString(36).toUpperCase();
  return 'AK' + core.padStart(4, '0');
}

async function ensureRefCode(userId) {
  const codeFallback = makeRefCode(userId);
  try {
    const database = getDb();
    try { await database.exec(`ALTER TABLE users ADD COLUMN ref_code TEXT`); } catch (_) {}
    let row = null;
    try { row = await database.get('SELECT ref_code FROM users WHERE user_id = ?', userId); } catch (_) {}
    if (row?.ref_code) return String(row.ref_code).toUpperCase();
    let code = codeFallback;
    for (let i = 0; i < 5; i++) {
      let clash = null;
      try { clash = await database.get('SELECT user_id FROM users WHERE ref_code = ? AND user_id != ?', code, userId); } catch (_) {}
      if (!clash) break;
      code = codeFallback + String(i + 1);
    }
    try { await database.run('UPDATE users SET ref_code = ? WHERE user_id = ?', code, userId); } catch (_) {}
    return code;
  } catch (e) {
    console.warn('ensureRefCode', e.message);
    return codeFallback;
  }
}

function buildRefLink(code) {
  const base = (process.env.MAX_BOT_LINK || process.env.BOT_INVITE_LINK || 'https://max.ru/info_kgsxa_bot').replace(/\/?$/, '');
  // MAX: start-параметр через ?start=
  if (base.includes('?')) return `${base}&start=ref_${code}`;
  return `${base}?start=ref_${code}`;
}




/** Внутренние хуки бота: обязательный X-Internal-Secret */

function normalizeSecret(v) {
  let s = String(v ?? '').replace(/^\uFEFF/, '').trim();
  // убрать обрамляющие кавычки из .env: "pass" или 'pass'
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1).trim();
  }
  return s.replace(/\r/g, '');
}

function requireInternalSecret(req, res, next) {
  const secret = process.env.INTERNAL_API_SECRET || '';
  if (!secret || secret.length < 8) {
    console.error('[security] INTERNAL_API_SECRET не задан или слишком короткий — internal API закрыт');
    return res.status(503).json({ error: 'internal_api_disabled', message: 'Задайте INTERNAL_API_SECRET в .env' });
  }
  const given = req.headers['x-internal-secret'] || req.body?.secret || '';
  try {
    const a = Buffer.from(String(secret));
    const b = Buffer.from(String(given));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(403).json({ error: 'forbidden' });
    }
  } catch (_) {
    return res.status(403).json({ error: 'forbidden' });
  }
  next();
}

function checkAdminPass(req, res, next) {
  const pass = normalizeSecret(req.headers['x-admin-pass'] || req.headers['x-admin-password'] || '');
  const expected = normalizeSecret(
    process.env.WEB_DEAN_PASSWORD ||
    process.env.ADMIN_PASSWORD ||
    process.env.WEB_ADMIN_PASSWORD ||
    ''
  );
  if (!expected || expected === 'deanweb2025') {
    console.error('[security] WEB_DEAN_PASSWORD не задан или дефолтный — админка закрыта');
    return res.status(503).json({
      error: 'admin_disabled',
      message: 'Задайте WEB_DEAN_PASSWORD в .env (не deanweb2025). pm2 restart после правки.'
    });
  }
  if (!pass || pass !== expected) {
    console.warn('[admin-auth] mismatch: gotLen=%s expectedLen=%s', pass.length, expected.length);
    return res.status(401).json({
      error: 'Неверный пароль',
      hint: 'Длина введённого: ' + pass.length + ', в env: ' + expected.length + '. Проверь кавычки в .env и pm2 restart.'
    });
  }
  next();
}

/** Редактор БД — ADMIN_DB_PASSWORD или WEB_DEAN_PASSWORD */
function checkAdminDbPass(req, res, next) {
  const pass = normalizeSecret(req.headers['x-admin-pass'] || '');
  const expected = normalizeSecret(
    process.env.ADMIN_DB_PASSWORD ||
    process.env.WEB_DEAN_PASSWORD ||
    process.env.ADMIN_PASSWORD ||
    ''
  );
  if (!expected || expected === 'deanweb2025') {
    return res.status(503).json({
      error: 'admin_db_disabled',
      message: 'Задайте ADMIN_DB_PASSWORD или WEB_DEAN_PASSWORD в .env'
    });
  }
  if (!pass || pass !== expected) {
    return res.status(401).json({ error: 'Неверный пароль' });
  }
  next();
}

// ===== CORS =====
app.use(securityHeaders);
app.use((req, res, next) => {
  res.header('Access-Control-Allow-Origin', '*');
  res.header('Access-Control-Allow-Headers', 'X-API-Key, X-Admin-Pass, Content-Type, Authorization');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(200);
  next();
});

// ===== Прокси вебхуков на бот (Окна деканата - порт 4000) =====
app.use('/webhook/max-bot', express.json(), async (req, res) => {
  try {
    const fetch = (await import('node-fetch')).default;
    const response = await fetch('http://127.0.0.1:4000/webhook/max-bot', {
      method: req.method,
      headers: req.headers,
      body: req.method !== 'GET' && req.method !== 'HEAD' ? JSON.stringify(req.body) : undefined
    });
    const text = await response.text();
    res.status(response.status).send(text);
  } catch (err) {
    console.error('❌ Ошибка проксирования вебхука:', err);
    res.status(502).send('Bad Gateway');
  }
});

// ===== Прокси вебхука на бота "СтопГраффити" (порт 4001) =====
app.use('/webhook/graffiti', express.json(), async (req, res) => {
  try {
    const fetch = (await import('node-fetch')).default;
    const response = await fetch('http://127.0.0.1:4001/webhook/graffiti', {
      method: req.method,
      headers: req.headers,
      body: req.method !== 'GET' && req.method !== 'HEAD' ? JSON.stringify(req.body) : undefined
    });
    const text = await response.text();
    res.status(response.status).send(text);
  } catch (err) {
    console.error('❌ Ошибка проксирования вебхука (граффити):', err);
    res.status(502).send('Bad Gateway');
  }
});

// Увеличиваем лимит для картинок-аватарок

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// ===== SECURITY HELPERS =====
function escapeHtmlServer(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

/** Safe URL for img src: relative uploads, https, or data:image (not html/svg scriptable) */
function sanitizeMediaUrl(url, { allowDataImage = true, maxDataLen = 900000 } = {}) {
  if (url == null || url === '') return null;
  let u = String(url).trim();
  if (!u) return null;
  // strip control chars
  u = u.replace(/[\u0000-\u001F\u007F]/g, '');
  const low = u.toLowerCase();
  if (low.startsWith('javascript:') || low.startsWith('vbscript:')) return null;
  if (low.startsWith('data:')) {
    if (!allowDataImage) return null;
    // only raster images
    if (!/^data:image\/(png|jpe?g|gif|webp|bmp)(;base64)?,/i.test(u)) return null;
    if (u.length > maxDataLen) return null;
    return u;
  }
  if (u.startsWith('/')) {
    // only same-origin paths, no //evil
    if (u.startsWith('//')) return null;
    if (/[<>"']/.test(u)) return null;
    return u;
  }
  if (/^https?:\/\//i.test(u)) {
    try {
      const parsed = new URL(u);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
      return parsed.href;
    } catch { return null; }
  }
  return null;
}

/** Icon: emoji / short text OR safe media URL. Never raw HTML. */
function sanitizeIcon(icon) {
  if (icon == null || icon === '') return '🏅';
  let v = String(icon).trim();
  if (!v) return '🏅';
  v = v.replace(/[\u0000-\u001F\u007F]/g, '');
  // if looks like URL or path
  if (v.startsWith('/') || /^https?:\/\//i.test(v) || v.startsWith('data:')) {
    return sanitizeMediaUrl(v, { allowDataImage: true }) || '🏅';
  }
  // reject HTML-ish
  if (/[<>]|javascript:/i.test(v)) return '🏅';
  // limit length (emoji sequences can be longer)
  if (v.length > 32) v = v.slice(0, 32);
  return v;
}

/** Whitelist CSS fragments for frames (no url(), expression, @import) */
function sanitizeCssFragment(css) {
  if (!css) return null;
  let s = String(css).slice(0, 400);
  s = s.replace(/[\u0000-\u001F]/g, '');
  if (/url\s*\(|expression\s*\(|@import|javascript:|behavior\s*:|binding\s*:/i.test(s)) return null;
  // only allow simple color/border/shadow tokens
  if (!/^[a-z0-9#%,.\s()\-]{1,400}$/i.test(s.replace(/rgba?\([^)]*\)/gi, 'x'))) {
    // soft: strip dangerous, keep rest if mostly safe
    s = s.replace(/url\s*\([^)]*\)/gi, '')
         .replace(/expression\s*\([^)]*\)/gi, '')
         .replace(/javascript:[^;]*/gi, '');
  }
  return s.slice(0, 300);
}

function sanitizeShowcaseEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.achievement_id || '').slice(0, 64);
  if (!id || !/^[a-zA-Z0-9_\-]+$/.test(id)) return null;
  return {
    id,
    icon: sanitizeIcon(raw.icon),
    title: String(raw.title || raw.name || '').replace(/[<>]/g, '').slice(0, 80)
  };
}


function levelFromXp(xp) {
  xp = Math.max(0, Number(xp) || 0);
  // level 1 at 0; each next level needs 50 * level^2 cumulative approx via sqrt
  const level = Math.max(1, Math.floor(Math.sqrt(xp / 50)) + 1);
  const xpForCurrent = 50 * Math.pow(level - 1, 2);
  const xpForNext = 50 * Math.pow(level, 2);
  return {
    level,
    xp,
    xpInto: xp - xpForCurrent,
    xpNeed: Math.max(1, xpForNext - xpForCurrent),
    progress: Math.min(1, (xp - xpForCurrent) / Math.max(1, xpForNext - xpForCurrent))
  };
}

function titleFromLevel(level, achCount = 0) {
  if (achCount >= 20) return 'Легенда академии';
  if (achCount >= 10) return 'Магистр кампуса';
  if (level >= 20) return 'Архимаг АК';
  if (level >= 15) return 'Профессор гринда';
  if (level >= 10) return 'Старший курсант';
  if (level >= 6) return 'Курсант';
  if (level >= 3) return 'Новичок кампуса';
  return 'Абитуриент';
}

async function getUserXp(userId) {
  try {
    const row = await db.get(
      `SELECT COALESCE(SUM(CASE WHEN amount > 0 THEN amount ELSE 0 END), 0) as xp
       FROM coin_transactions WHERE user_id = ?`, userId
    );
    return row?.xp || 0;
  } catch {
    return 0;
  }
}

async function normalizeShowcaseForUser(userId, showcaseIn) {
  // Только реальные достижения пользователя. Иконка/название — строго из таблицы achievements.
  // Клиентские icon/title игнорируются (закрывает XSS и «говно в витрине»).
  const arr = Array.isArray(showcaseIn) ? showcaseIn.slice(0, 12) : [];
  let owned = new Set();
  try {
    const rows = await db.all(`SELECT achievement_id FROM user_achievements WHERE user_id = ?`, userId);
    owned = new Set(rows.map(r => String(r.achievement_id)));
  } catch (_) {}
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const id = String(item?.id || item?.achievement_id || '').slice(0, 64);
    if (!id || seen.has(id)) continue;
    if (!/^[a-zA-Z0-9_\-]+$/.test(id)) continue;
    if (!owned.has(id)) continue; // нет достижения — в витрину нельзя
    let row = null;
    try {
      row = await db.get(`SELECT id, title, name, icon FROM achievements WHERE id = ?`, id);
    } catch (_) {}
    if (!row) continue; // нет в каталоге — выкидываем
    out.push({
      id: String(row.id),
      icon: sanitizeIcon(row.icon),
      title: String(row.title || row.name || id).replace(/[<>]/g, '').slice(0, 80)
    });
    seen.add(id);
    if (out.length >= 6) break;
  }
  return out;
}

function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  // НЕ ставим X-Frame-Options: SAMEORIGIN — миниапп открывается внутри WebView/iframe MAX
  // frame-ancestors: разрешаем MAX и свой домен
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; " +
    "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://st.max.ru https://*.max.ru https://cdn.jsdelivr.net; " +
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; " +
    "font-src 'self' data: https://fonts.gstatic.com; " +
    "img-src 'self' data: https: blob:; " +
    "connect-src 'self' https: wss:; worker-src 'self' blob: https://cdn.jsdelivr.net https://unpkg.com; child-src 'self' blob:; " +
    "object-src 'none'; " +
    "base-uri 'self'; " +
    "frame-ancestors 'self' https://max.ru https://*.max.ru https://web.max.ru https://kgsxa.ru https://*.kgsxa.ru;"
  );
  next();
}


// ===== MINIAPP AUTH (MAX initData HMAC) =====
// Docs: https://dev.max.ru/docs/webapps/validation
const BOT_TOKEN = process.env.BOT_TOKEN || process.env.MAX_BOT_TOKEN || (typeof config !== 'undefined' && config.token) || '';
const SESSION_SECRET = process.env.MINIAPP_SESSION_SECRET || BOT_TOKEN || 'change-me-session';
const INITDATA_MAX_AGE_SEC = parseInt(process.env.INITDATA_MAX_AGE_SEC || '86400', 10); // 24h
const SESSION_TTL_SEC = parseInt(process.env.MINIAPP_SESSION_TTL_SEC || String(7 * 24 * 3600), 10); // 7d

function getBotToken() {
  return process.env.BOT_TOKEN || process.env.MAX_BOT_TOKEN || (typeof config !== 'undefined' && config.token) || BOT_TOKEN || '';
}

/** Validate window.WebApp.initData — two-step HMAC like Telegram/MAX docs */
function validateMaxInitData(initData, botToken, maxAgeSec = INITDATA_MAX_AGE_SEC) {
  if (!initData || !botToken) return { ok: false, reason: 'missing' };
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return { ok: false, reason: 'no_hash' };
    const pairs = [];
    for (const [k, v] of params.entries()) {
      if (k === 'hash') continue;
      pairs.push(`${k}=${v}`);
    }
    pairs.sort();
    const dataCheckString = pairs.join('\n');
    const secretKey = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const computed = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
    const a = Buffer.from(computed, 'hex');
    const b = Buffer.from(String(hash).toLowerCase(), 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, reason: 'bad_hash' };
    }
    const authDate = parseInt(params.get('auth_date') || '0', 10);
    if (!authDate) return { ok: false, reason: 'no_auth_date' };
    const age = Math.floor(Date.now() / 1000) - authDate;
    if (maxAgeSec > 0 && age > maxAgeSec) return { ok: false, reason: 'expired', age };
    let user = null;
    const userRaw = params.get('user');
    if (userRaw) {
      try { user = JSON.parse(userRaw); } catch (_) {
        try { user = JSON.parse(decodeURIComponent(userRaw)); } catch (_) {}
      }
    }
    const userId = user?.id ?? user?.user_id;
    if (!userId) return { ok: false, reason: 'no_user' };
    return {
      ok: true,
      userId: parseInt(userId, 10),
      user,
      authDate,
      startParam: params.get('start_param') || null
    };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}
function b64urlJson(obj) {
  return b64url(JSON.stringify(obj));
}
function fromB64url(str) {
  const s = String(str).replace(/-/g, '+').replace(/_/g, '/');
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s + pad, 'base64').toString('utf8');
}

function issueSessionToken(userId) {
  const header = b64urlJson({ alg: 'HS256', typ: 'JWT' });
  const now = Math.floor(Date.now() / 1000);
  const payload = b64urlJson({ sub: String(userId), iat: now, exp: now + SESSION_TTL_SEC });
  const data = `${header}.${payload}`;
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  return `${data}.${sig}`;
}

function verifySessionToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const data = `${header}.${payload}`;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  try {
    const a = Buffer.from(expected);
    const b = Buffer.from(sig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const body = JSON.parse(fromB64url(payload));
    if (!body.sub || !body.exp) return null;
    if (body.exp < Math.floor(Date.now() / 1000)) return null;
    return parseInt(body.sub, 10);
  } catch (_) {
    return null;
  }
}

/** Resolve authenticated userId: Bearer session OR valid initData. Never trust body userId for writes. */
function resolveAuthUserId(req) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) {
    const uid = verifySessionToken(auth.slice(7).trim());
    if (uid) return uid;
  }
  const hdr = req.headers['x-max-init-data'] || req.headers['x-init-data'];
  if (hdr) {
    const v = validateMaxInitData(String(hdr), getBotToken());
    if (v.ok) return v.userId;
  }
  // body/query initData for one-shot
  const initData = req.body?.initData || req.query?.initData;
  if (initData) {
    const v = validateMaxInitData(String(initData), getBotToken());
    if (v.ok) return v.userId;
  }
  return null;
}


function authUid(req, bodyField = false) {
  // Prefer session / initData. Body userId is NOT trusted unless explicitly allowed (legacy read-only).
  const fromAuth = req.authUserId != null ? parseInt(req.authUserId, 10) : null;
  if (fromAuth) return fromAuth;
  const resolved = resolveAuthUserId(req);
  if (resolved) return parseInt(resolved, 10) || resolved;
  if (bodyField && req.body) {
    const b = parseInt(req.body.userId ?? req.body.user_id, 10);
    if (b) return b;
  }
  return null;
}

async function addCoins(userId, amount, reason) {
  userId = String(userId == null ? '' : userId).trim();
  amount = Number(amount);
  if (!userId) return 0;
  if (!Number.isFinite(amount) || amount === 0) {
    const row = await db.get('SELECT coins FROM users WHERE user_id = ?', userId);
    return row?.coins ?? 0;
  }
  amount = Math.trunc(amount);

  const user = await db.get('SELECT user_id, coins FROM users WHERE user_id = ?', userId);
  if (!user) {
    const err = new Error('user_not_found');
    err.code = 'user_not_found';
    throw err;
  }

  // не уводим баланс в минус при списании
  let apply = amount;
  const cur = Number(user.coins) || 0;
  if (apply < 0 && cur + apply < 0) apply = -cur;

  if (apply === 0) return cur;

  await db.run('UPDATE users SET coins = COALESCE(coins,0) + ? WHERE user_id = ?', apply, userId);
  try {
    await db.run(
      `INSERT INTO coin_transactions (user_id, amount, reason, created_at) VALUES (?, ?, ?, datetime('now'))`,
      userId, apply, String(reason || 'reward').slice(0, 200)
    );
  } catch (e) {
    try {
      await db.run(
        `INSERT INTO coin_transactions (user_id, amount, reason) VALUES (?, ?, ?)`,
        userId, apply, String(reason || 'reward').slice(0, 200)
      );
    } catch (e2) {
      console.warn('coin_transactions insert', e2.message);
    }
  }
  return (await db.get('SELECT coins FROM users WHERE user_id = ?', userId))?.coins || 0;
}



function requireMiniappAuth(req, res, next) {
  const uid = resolveAuthUserId(req);
  if (!uid) {
    return res.status(401).json({ error: 'auth_required', message: 'Нужна авторизация MAX WebApp (initData)' });
  }
  req.authUserId = uid;
  // overwrite spoofable fields
  if (req.body && typeof req.body === 'object') {
    req.body.userId = uid;
    req.body.user_id = uid;
  }
  if (req.query && typeof req.query === 'object') {
    req.query.user_id = String(uid);
    req.query.userId = String(uid);
  }
  next();
}

/** Optional auth: if present, bind userId; if not, leave public */
function optionalMiniappAuth(req, res, next) {
  const uid = resolveAuthUserId(req);
  if (uid) {
    req.authUserId = uid;
    if (req.body && typeof req.body === 'object') {
      req.body.userId = uid;
      req.body.user_id = uid;
    }
    if (req.query && typeof req.query === 'object') {
      req.query.user_id = String(uid);
      req.query.userId = String(uid);
    }
  }
  next();
}

app.post('/api/miniapp/auth', express.json(), (req, res) => {
  const initData = req.body?.initData || req.headers['x-max-init-data'] || '';
  const token = getBotToken();
  if (!token) {
    console.error('[auth] BOT_TOKEN not set');
    return res.status(500).json({ error: 'server_misconfigured', message: 'BOT_TOKEN не задан' });
  }
  const v = validateMaxInitData(String(initData), token);
  if (!v.ok) {
    console.warn('[auth] initData fail:', v.reason);
    return res.status(401).json({ error: 'invalid_init_data', reason: v.reason });
  }
  const sessionToken = issueSessionToken(v.userId);
  res.json({
    ok: true,
    userId: v.userId,
    sessionToken,
    expiresIn: SESSION_TTL_SEC,
    startParam: v.startParam,
    user: v.user
  });
});

console.log('[auth] Miniapp MAX initData auth enabled, token', getBotToken() ? 'SET' : 'MISSING');

// Закрыть мутирующие и приватные miniapp-эндпоинты
const MINIAPP_AUTH_EXACT = new Set([
  'POST /api/miniapp/buy',
  'POST /api/miniapp/buy-custom-bg',
  'POST /api/miniapp/equip',
  'POST /api/miniapp/unequip',
  'POST /api/miniapp/wheel/spin',
  'GET /api/miniapp/games',
  'POST /api/miniapp/chess/start',
  'GET /api/miniapp/chess/active',
  'POST /api/miniapp/chess/move',
  'POST /api/miniapp/chess/resign',
  'POST /api/miniapp/chess/pvp/create',
  'POST /api/miniapp/chess/pvp/join',
  'GET /api/miniapp/chess/bots',
  'POST /api/miniapp/quests/claim',
  'POST /api/miniapp/quests/claim-referral',
  'POST /api/miniapp/quests/complete',
  'POST /api/miniapp/apply-referral',
  'POST /api/miniapp/profile-settings',
  'POST /api/miniapp/save-profile',
  'POST /api/miniapp/update-profile',
  'POST /api/miniapp/track-open',
  'GET /api/miniapp/coins-profile',
  'GET /api/miniapp/quests',
  'GET /api/miniapp/referral-info',
  'GET /api/miniapp/wheel',
  'GET /api/miniapp/shop',
  'GET /api/miniapp/my-rank',
  'GET /api/miniapp/level',
  'POST /api/miniapp/status',
  'GET /api/miniapp/poll',
  'POST /api/miniapp/poll/vote',
  'POST /api/miniapp/gift',
  'GET /api/miniapp/chat',
  'POST /api/miniapp/chat',
  'POST /api/miniapp/report-error',
  'GET /api/miniapp/profile-bgs',
]);
app.use('/api/miniapp', (req, res, next) => {
  if (req.path === '/auth' || req.path === '/auth/') return next();
  const key = `${req.method} /api/miniapp${req.path}`.replace(/\/$/, '');
  // also match without trailing
  const key2 = `${req.method} /api/miniapp${req.path}`;
  if (MINIAPP_AUTH_EXACT.has(key) || MINIAPP_AUTH_EXACT.has(key2) ||
      MINIAPP_AUTH_EXACT.has(`${req.method} /api/miniapp${req.path.replace(/\/$/, '')}`)) {
    return requireMiniappAuth(req, res, next);
  }
  // POST anything under miniapp except public-ish
  if (req.method === 'POST' && !req.path.includes('auth')) {
    return requireMiniappAuth(req, res, next);
  }
  return next();
});



app.use('/api/miniapp', miniappAnalyticsMiddleware);
app.use(express.static(path.join(__dirname, 'public')));

await initDatabase();
const db = getDb();

// ===== Quest / profile / achievements schema =====

try {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS coin_transactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      amount INTEGER NOT NULL,
      reason TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);
  await db.exec(`CREATE INDEX IF NOT EXISTS idx_coin_tx_user ON coin_transactions(user_id)`);
  await db.exec(`CREATE INDEX IF NOT EXISTS idx_coin_tx_created ON coin_transactions(created_at)`);
} catch (e) { console.warn('coin_transactions schema', e.message); }

await db.exec(`
  CREATE TABLE IF NOT EXISTS daily_progress (
    user_id INTEGER NOT NULL,
    day TEXT NOT NULL,
    quest_id TEXT NOT NULL,
    done INTEGER DEFAULT 0,
    claimed INTEGER DEFAULT 0,
    PRIMARY KEY (user_id, day, quest_id)
  );
  CREATE TABLE IF NOT EXISTS referral_rewards_claimed (
    user_id INTEGER NOT NULL,
    milestone INTEGER NOT NULL,
    claimed_at TEXT DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, milestone)
  );
  CREATE TABLE IF NOT EXISTS profile_settings (
    user_id INTEGER PRIMARY KEY,
    showcase TEXT DEFAULT '[]',
    bg_id TEXT,
    bg_color TEXT,
    updated_at TEXT DEFAULT (datetime('now'))
  );
`);
try { await db.exec(`ALTER TABLE achievements ADD COLUMN title TEXT`); } catch (_) {}
try { await db.exec(`ALTER TABLE achievements ADD COLUMN condition_type TEXT`); } catch (_) {}
try { await db.exec(`ALTER TABLE achievements ADD COLUMN condition_value TEXT`); } catch (_) {}
try { await db.exec(`ALTER TABLE achievements ADD COLUMN reward_coins INTEGER DEFAULT 0`); } catch (_) {}
try { await db.exec(`ALTER TABLE achievements ADD COLUMN is_active INTEGER DEFAULT 1`); } catch (_) {}
try { await db.exec(`ALTER TABLE wheel_spins ADD COLUMN used_extra INTEGER DEFAULT 0`); } catch (_) {}

await db.exec(`
  CREATE TABLE IF NOT EXISTS profile_bgs (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    css TEXT,
    image_url TEXT,
    is_active INTEGER DEFAULT 1,
    sort_order INTEGER DEFAULT 0
  );
`);
try {
  const bc = await db.get('SELECT COUNT(*) as c FROM profile_bgs');
  if (!bc || !bc.c) {
    await db.run(`INSERT INTO profile_bgs (id, name, css, sort_order) VALUES
      ('emerald', 'Изумруд', 'linear-gradient(160deg,#0a3d32 0%,#12352b 45%,#061612 100%)', 1),
      ('gold', 'Золото', 'linear-gradient(160deg,#3d2e0a 0%,#2b2412 45%,#061612 100%)', 2),
      ('night', 'Ночь', 'linear-gradient(160deg,#0a1628 0%,#0d1b2a 45%,#061012 100%)', 3),
      ('violet', 'Лич', 'linear-gradient(160deg,#2a0a3d 0%,#1a1230 45%,#0a0612 100%)', 4),
      ('fire', 'Огонь', 'linear-gradient(160deg,#3d150a 0%,#2b1210 45%,#120806 100%)', 5)
    `);
  }
} catch (e) { console.warn('profile_bgs seed', e.message); }

try {
  const bgShop = await db.get(`SELECT COUNT(*) as c FROM shop_items WHERE category = 'profile_bg'`);
  if (!bgShop || !bgShop.c) {
    const bgs = await db.all(`SELECT * FROM profile_bgs WHERE is_active = 1`);
    const list = (bgs && bgs.length) ? bgs : [
      { id: 'emerald', name: 'Изумруд', css: 'linear-gradient(160deg,#0a3d32,#061612)', image_url: null },
      { id: 'gold', name: 'Золото', css: 'linear-gradient(160deg,#3d2e0a,#061612)', image_url: null },
      { id: 'night', name: 'Ночь', css: 'linear-gradient(160deg,#0a1628,#061012)', image_url: null },
      { id: 'violet', name: 'Лич', css: 'linear-gradient(160deg,#2a0a3d,#0a0612)', image_url: null },
      { id: 'fire', name: 'Огонь', css: 'linear-gradient(160deg,#3d150a,#120806)', image_url: null },
    ];
    const prices = { emerald: 100, gold: 250, night: 150, violet: 200, fire: 200 };
    for (const b of list) {
      const sid = 'bg_' + b.id;
      const meta = JSON.stringify({ css: b.css || null, image_url: b.image_url || null, bg_id: b.id });
      await db.run(
        `INSERT OR IGNORE INTO shop_items (id, name, description, price, category, icon, max_per_user, is_consumable, is_active, metadata)
         VALUES (?, ?, ?, ?, 'profile_bg', '🖼️', 1, 0, 1, ?)`,
        sid, 'Фон: ' + (b.name || b.id), 'Фон для вкладки профиля', prices[b.id] || 150, meta
      );
    }
    console.log('[shop] seeded profile_bg items');

  }
} catch (e) { console.warn('bg shop seed', e.message); }

try {
  await db.run(
    `INSERT OR IGNORE INTO shop_items (id, name, description, price, category, icon, max_per_user, is_consumable, is_active, metadata)
     VALUES ('bg_custom_make', 'Кастомный фон', 'Загрузи свою картинку/GIF и придумай название. Фон только у тебя в сумке.', 300, 'profile_bg', '🖼️', 0, 0, 1, ?)`,
    JSON.stringify({ custom: true })
  );
} catch (e) { console.warn('custom bg shop seed', e.message); }

try {
  await db.run(
    `INSERT INTO shop_items (id, name, description, price, category, icon, max_per_user, is_consumable, is_active, metadata)
     VALUES ('bg_custom_make', 'Кастомный фон', 'Загрузи свою картинку/GIF и придумай название. Фон только у тебя в сумке.', 300, 'profile_bg', '🖼️', 0, 0, 1, ?)
     ON CONFLICT(id) DO UPDATE SET is_active = 1, max_per_user = 0, category = 'profile_bg',
       name = excluded.name, description = excluded.description, metadata = excluded.metadata`,
    JSON.stringify({ custom: true })
  );
  console.log('[shop] bg_custom_make ensured');
} catch (e) { console.warn('bg_custom_make ensure', e.message); }

try {
  const t = await db.get(`SELECT COUNT(*) as c FROM wheel_prizes WHERE prize_type LIKE 'temp_%' OR prize_value LIKE '%|%'`);
  if (!t || !t.c) {
    await db.run(
      `INSERT OR IGNORE INTO wheel_prizes (id, name, prize_type, prize_value, chance, icon, color, sort_order, is_active)
       VALUES ('w_temp_frame_3d', 'Рамка на 3 дня', 'temp_item', 'frame_gold|3', 6, '🖼️', '#f5c542', 10, 1)`
    );
    await db.run(
      `INSERT OR IGNORE INTO wheel_prizes (id, name, prize_type, prize_value, chance, icon, color, sort_order, is_active)
       VALUES ('w_temp_prefix_3d', 'Префикс на 3 дня', 'temp_item', 'prefix_pro|3', 6, '✨', '#2dd4a8', 11, 1)`
    );
  }
} catch (e) { console.warn('temp wheel seed', e.message); }






await db.exec(`
  CREATE TABLE IF NOT EXISTS quest_defs (
    id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    description TEXT,
    reward INTEGER DEFAULT 10,
    quest_type TEXT DEFAULT 'daily',
    trigger_key TEXT,
    auto_complete INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1,
    sort_order INTEGER DEFAULT 0,
    icon TEXT DEFAULT '📋'
  );
`);
// seed defaults if empty
try {
  const qc = await db.get('SELECT COUNT(*) as c FROM quest_defs');
  if (!qc || !qc.c) {
    await db.run(`INSERT INTO quest_defs (id, title, description, reward, quest_type, trigger_key, auto_complete, sort_order, icon) VALUES
      ('open_miniapp', 'Зайти в академию', 'Открыть миниапп', 15, 'daily', 'open_miniapp', 1, 1, '🏠'),
      ('view_schedule', 'Посмотреть расписание', 'Открыть расписание', 20, 'daily', 'view_schedule', 0, 2, '📅'),
      ('spin_wheel', 'Крутануть колесо', 'Одна крутка за день', 10, 'daily', 'spin_wheel', 0, 3, '🎰')
    `);
  }
} catch (e) { console.warn('quest seed', e.message); }

try {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS user_temp_rewards (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      item_id TEXT NOT NULL,
      category TEXT,
      source TEXT,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);
  await db.exec(`CREATE INDEX IF NOT EXISTS idx_temp_rewards_user ON user_temp_rewards(user_id)`);
  await db.exec(`CREATE INDEX IF NOT EXISTS idx_temp_rewards_exp ON user_temp_rewards(expires_at)`);
} catch (e) { console.warn('user_temp_rewards', e.message); }
try { await db.exec(`ALTER TABLE quest_defs ADD COLUMN reward_item_id TEXT`); } catch (_) {}
try { await db.exec(`ALTER TABLE quest_defs ADD COLUMN reward_days INTEGER DEFAULT 0`); } catch (_) {}




// ===== КОЛЕСО ФОРТУНЫ: таблицы =====
await db.exec(`
  CREATE TABLE IF NOT EXISTS wheel_prizes (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    prize_type TEXT NOT NULL,
    prize_value TEXT NOT NULL,
    chance REAL NOT NULL DEFAULT 1,
    icon TEXT DEFAULT '🎁',
    color TEXT DEFAULT '#2dd4a8',
    is_active INTEGER DEFAULT 1,
    sort_order INTEGER DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS wheel_spins (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER NOT NULL,
    prize_id TEXT,
    prize_name TEXT,
    prize_type TEXT,
    prize_value TEXT,
    spun_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_wheel_spins_user_date ON wheel_spins(user_id, spun_at);
`);
const wheelCount = await db.get('SELECT COUNT(*) as c FROM wheel_prizes');
if (wheelCount.c === 0) {
  const defaults = [
    { id: 'w_coins_10',  name: '10 АК',  prize_type: 'coins', prize_value: '10',  chance: 30, icon: '🪙', color: '#2dd4a8' },
    { id: 'w_coins_25',  name: '25 АК',  prize_type: 'coins', prize_value: '25',  chance: 20, icon: '🪙', color: '#5b8def' },
    { id: 'w_coins_50',  name: '50 АК',  prize_type: 'coins', prize_value: '50',  chance: 12, icon: '💎', color: '#c084fc' },
    { id: 'w_coins_100', name: '100 АК', prize_type: 'coins', prize_value: '100', chance: 5,  icon: '👑', color: '#f5c542' },
    { id: 'w_nothing',   name: 'Пусто',  prize_type: 'coins', prize_value: '0',   chance: 25, icon: '💨', color: '#6b7280' },
    { id: 'w_coins_5',   name: '5 АК',   prize_type: 'coins', prize_value: '5',   chance: 8,  icon: '🪙', color: '#7db8a4' },
  ];
  for (const p of defaults) {
    await db.run(
      `INSERT INTO wheel_prizes (id, name, prize_type, prize_value, chance, icon, color, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
      p.id, p.name, p.prize_type, p.prize_value, p.chance, p.icon, p.color
    );
  }
  
console.log('[WHEEL] Созданы дефолтные призы');
}

// ===== Analytics =====
await db.exec(`
  CREATE TABLE IF NOT EXISTS analytics_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id INTEGER,
    event TEXT NOT NULL,
    meta TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_analytics_event_date ON analytics_events(event, created_at);
  CREATE INDEX IF NOT EXISTS idx_analytics_user ON analytics_events(user_id, event);
`);
try { await db.exec(`ALTER TABLE users ADD COLUMN created_at DATETIME`); } catch (e) {}
try { await db.exec(`ALTER TABLE users ADD COLUMN ref_code TEXT`); } catch (e) {}
try { await db.exec(`ALTER TABLE users ADD COLUMN referred_by INTEGER`); } catch (e) {}
try { await db.exec(`ALTER TABLE users ADD COLUMN extra_spins INTEGER DEFAULT 0`); } catch (e) {}

try { await db.exec(`ALTER TABLE profile_settings ADD COLUMN status TEXT`); } catch (_) {}
try { await db.exec(`ALTER TABLE users ADD COLUMN custom_status TEXT`); } catch (_) {}
try {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS polls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      question TEXT NOT NULL,
      options TEXT NOT NULL,
      active INTEGER DEFAULT 1,
      day_key TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);
  await db.exec(`CREATE TABLE IF NOT EXISTS app_kv (key TEXT PRIMARY KEY, value TEXT)`);
  await db.exec(`
    CREATE TABLE IF NOT EXISTS poll_votes (
      poll_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      option_idx INTEGER NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (poll_id, user_id)
    )
  `);
} catch (e) { console.warn('polls schema', e.message); }


try { await db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_ref_code ON users(ref_code)`); } catch (e) {}
try { await db.run(`UPDATE users SET created_at = COALESCE(created_at, last_seen, datetime('now')) WHERE created_at IS NULL`); } catch (e) {}



// ===== Таблица window_settings =====
await db.exec(`
  CREATE TABLE IF NOT EXISTS window_settings (
    window_id INTEGER PRIMARY KEY,
    faculties TEXT NOT NULL
  )
`);

const defaultFaculties = { 1: ['2', '3'], 2: ['4', '5', '6'], 3: ['7', '8'] };
for (const [winId, facs] of Object.entries(defaultFaculties)) {
  const existing = await db.get('SELECT window_id FROM window_settings WHERE window_id = ?', parseInt(winId));
  if (!existing) {
    await db.run('INSERT INTO window_settings (window_id, faculties) VALUES (?, ?)', parseInt(winId), JSON.stringify(facs));
    console.log(`[DB] Созданы настройки для окна ${winId}: ${facs.join(', ')}`);
  }
}

// ===== Таблица queue_config =====
await db.exec(`
  CREATE TABLE IF NOT EXISTS queue_config (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    config TEXT NOT NULL
  )
`);

const defaultQueueConfig = {
  left:  { type: 'text', text: 'ЗАПИСАТЬСЯ\nВ ДЕКАНАТ', arrow: '→' },
  center: {
    type: 'qr',
    qrData: 'https://max.ru/info_kgsxa_bot?start=auth',
    caption: 'Наведите камеру MAX',
    subcaption: 'Бот КГСХА: запись и справки'
  },
  right: { type: 'text', text: 'ЗАКАЗАТЬ\nСПРАВКИ ОНЛАЙН', arrow: '←' }
};

const existingCfg = await db.get('SELECT id FROM queue_config WHERE id = 1');
if (!existingCfg) {
  await db.run('INSERT INTO queue_config (id, config) VALUES (1, ?)', JSON.stringify(defaultQueueConfig));
  console.log('[DB] Создан дефолтный конфиг очереди');
}

// конфиг экрана очереди — в БД (файл часто без прав записи)
try {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS display_config (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      config TEXT NOT NULL
    )
  `);
  const dc = await db.get('SELECT id FROM display_config WHERE id = 1');
  if (!dc) {
    // попробуем перенести из файла, если есть
    let seed = null;
    for (const fp of [
      path.join(process.cwd(), 'data', 'display_config.json'),
      path.join(__dirname, 'data', 'display_config.json'),
      path.join(__dirname, '..', 'data', 'display_config.json'),
    ]) {
      try {
        if (fs.existsSync(fp)) {
          seed = fs.readFileSync(fp, 'utf8');
          JSON.parse(seed);
          break;
        }
      } catch (_) { seed = null; }
    }
    if (!seed) seed = JSON.stringify({
      colors: {
        hayBg: '#f6e8bc', cardBg: '#ffffff', textMain: '#1e293b',
        accentRed: '#e65100', accentGreen: '#2c4b1e', accentGreenLight: '#a3c293', divider: '#e2e8f0'
      },
      stickers: [],
      texts: {
        infoTitle: 'Информация',
        infoText: 'Уважаемые студенты!<br><br>Пожалуйста, следите за экраном.',
        workHours: 'Мы работаем ежедневно<br>с 8:00 до 17:00'
      }
    });
    await db.run('INSERT INTO display_config (id, config) VALUES (1, ?)', seed);
    console.log('[DB] Создан display_config');
  }
} catch (e) {
  console.warn('[DB] display_config', e.message);
}

// ===== ИНИЦИАЛИЗАЦИЯ МАГАЗИНА =====
const shopCount = await db.get('SELECT COUNT(*) as c FROM shop_items');
if (shopCount.c === 0) {
  const defaultItems = [
    { id: 'mrs_2_points', name: '2 балла в МРС', description: 'Начисление 2 баллов в личный кабинет МРС', price: 50, category: 'mrs_points', icon: '📊', max_per_user: 1, is_consumable: 1, metadata: null },
    { id: 'walk_ticket', name: 'Билет на прогулку', description: 'Освобождает от одной пары', price: 100, category: 'walk_ticket', icon: '🎫', max_per_user: 1, is_consumable: 1, metadata: null },
    { id: 'paid_hour', name: 'Платный час', description: 'Дополнительный час в лаборатории', price: 200, category: 'paid_hour', icon: '⏰', max_per_user: 2, is_consumable: 1, metadata: null },
    { id: 'merch_sticker', name: 'Стикерпак', description: 'Набор наклеек с логотипом КГСХА', price: 150, category: 'merch', icon: '🎨', max_per_user: 3, is_consumable: 0, metadata: null },
    { id: 'merch_mug', name: 'Кружка КГСХА', description: 'Брендированная кружка', price: 300, category: 'merch', icon: '☕', max_per_user: 1, is_consumable: 0, metadata: null },
    { id: 'merch_tshirt', name: 'Футболка КГСХА', description: 'Стильная футболка с логотипом', price: 500, category: 'merch', icon: '👕', max_per_user: 1, is_consumable: 0, metadata: null },
    { id: 'prefix_pro', name: 'Префикс PRO', description: 'Зелёный префикс PRO рядом с ником', price: 300, category: 'prefix', icon: '✨', max_per_user: 1, is_consumable: 0, metadata: JSON.stringify({ text: 'PRO', color: '#4caf50' }) },
    { id: 'prefix_master', name: 'Префикс МАСТЕР', description: 'Оранжевый префикс МАСТЕР рядом с ником', price: 500, category: 'prefix', icon: '👑', max_per_user: 1, is_consumable: 0, metadata: JSON.stringify({ text: 'МАСТЕР', color: '#ff9800' }) },
    { id: 'prefix_legend', name: 'Префикс ЛЕГЕНДА', description: 'Редкий префикс ЛЕГЕНДА', price: 1000, category: 'prefix', icon: '🌟', max_per_user: 1, is_consumable: 0, metadata: JSON.stringify({ text: 'ЛЕГЕНДА', color: '#e91e63' }) },
    { id: 'frame_gold', name: 'Золотая рамка', description: 'Золотая рамка для аватарки', price: 400, category: 'frame', icon: '🟡', max_per_user: 1, is_consumable: 0, metadata: JSON.stringify({ border: '3px solid #ffd700', shadow: '0 0 15px #ffd700' }) },
    { id: 'frame_neon', name: 'Неоновая рамка', description: 'Неоновая рамка для аватарки', price: 600, category: 'frame', icon: '💜', max_per_user: 1, is_consumable: 0, metadata: JSON.stringify({ border: '3px solid #9c27b0', shadow: '0 0 20px #9c27b0' }) },
    { id: 'frame_fire', name: 'Рамка Огонь', description: 'Пылающая рамка для аватарки', price: 800, category: 'frame', icon: '🔥', max_per_user: 1, is_consumable: 0, metadata: JSON.stringify({ border: '3px solid #ff5722', shadow: '0 0 25px #ff5722' }) }
  ];
  for (const item of defaultItems) {
    await db.run(`INSERT INTO shop_items (id, name, description, price, category, icon, max_per_user, is_consumable, metadata) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      item.id, item.name, item.description, item.price, item.category, item.icon, item.max_per_user, item.is_consumable, item.metadata);
  }
  console.log('[SHOP] Созданы дефолтные товары');
}

// ===== Конфиг экрана очереди =====
function resolveDisplayConfigPath() {
  const candidates = [
    path.join(process.cwd(), 'data', 'display_config.json'),
    path.join(__dirname, 'data', 'display_config.json'),
    path.join(__dirname, '..', 'data', 'display_config.json'),
    path.join(process.cwd(), 'web', 'data', 'display_config.json'),
  ];
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch (_) {}
  }
  // default write target
  const dir = path.join(process.cwd(), 'data');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (_) {}
  return path.join(dir, 'display_config.json');
}
let DISPLAY_CONFIG_FILE = resolveDisplayConfigPath();
const defaultDisplayConfig = {
  colors: {
    hayBg: '#f6e8bc', cardBg: '#ffffff', textMain: '#1e293b',
    accentRed: '#e65100', accentGreen: '#2c4b1e', accentGreenLight: '#a3c293', divider: '#e2e8f0'
  },
  defaultPalette: [
    '#f6e8bc', '#ffffff', '#1e293b', '#e65100', '#2c4b1e', '#a3c293', '#e2e8f0',
    '#f44336', '#2196f3', '#4caf50', '#ffeb3b', '#9c27b0', '#607d8b'
  ],
  texts: {
    infoTitle: 'Информация',
    infoText: 'Уважаемые студенты!<br><br>Пожалуйста, следите за экраном и подходите к своему окну, как только увидите свой номер.<br><br>Не забывайте документы.',
    workHours: 'Мы работаем ежедневно<br>с 8:00 до 17:00'
  },
  features: { enableTts: true, highlightLatest: true },
  stickers: [],
  layout: {
    queue: { x: 5, y: 15 },
    info: { x: 72, y: 10 },
    clock: { x: 72, y: 65 },
    hours: { x: 72, y: 85 }
  }
};

let _displayConfigCache = null;

async function loadDisplayConfigFromDb() {
  try {
    if (typeof db !== 'undefined' && db) {
      const row = await db.get('SELECT config FROM display_config WHERE id = 1');
      if (row && row.config) {
        const parsed = JSON.parse(row.config);
        if (parsed && typeof parsed === 'object') {
          _displayConfigCache = { ...defaultDisplayConfig, ...parsed };
          return _displayConfigCache;
        }
      }
    }
  } catch (e) {
    console.warn('[display-config] db read', e.message);
  }
  // fallback file
  try {
    for (const fp of [
      path.join(process.cwd(), 'data', 'display_config.json'),
      path.join(__dirname, 'data', 'display_config.json'),
      path.join(__dirname, '..', 'data', 'display_config.json'),
    ]) {
      if (fs.existsSync(fp)) {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          _displayConfigCache = { ...defaultDisplayConfig, ...parsed };
          return _displayConfigCache;
        }
      }
    }
  } catch (e) {
    console.warn('[display-config] file read', e.message);
  }
  _displayConfigCache = { ...defaultDisplayConfig };
  return _displayConfigCache;
}

function getDisplayConfig() {
  if (_displayConfigCache) return { ..._displayConfigCache };
  // sync fallback
  try {
    for (const fp of [
      path.join(process.cwd(), 'data', 'display_config.json'),
      path.join(__dirname, 'data', 'display_config.json'),
      path.join(__dirname, '..', 'data', 'display_config.json'),
    ]) {
      if (fs.existsSync(fp)) {
        const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          _displayConfigCache = { ...defaultDisplayConfig, ...parsed };
          return { ..._displayConfigCache };
        }
      }
    }
  } catch (_) {}
  return { ...defaultDisplayConfig };
}

async function saveDisplayConfig(cfg) {
  const payload = JSON.stringify(cfg, null, 2);
  // 1) БД — основной способ
  try {
    await db.exec(`
      CREATE TABLE IF NOT EXISTS display_config (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        config TEXT NOT NULL
      )
    `);
    await db.run(
      `INSERT INTO display_config (id, config) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET config = excluded.config`,
      payload
    );
    _displayConfigCache = { ...defaultDisplayConfig, ...cfg };
  } catch (e) {
    console.error('[display-config] db write', e);
    throw e;
  }
  // 2) файл — best effort
  for (const dir of [
    path.join(process.cwd(), 'data'),
    path.join(__dirname, 'data'),
    path.join(__dirname, '..', 'data'),
  ]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'display_config.json'), payload, 'utf8');
      break;
    } catch (e) {
      console.warn('[display-config] file write skip', dir, e.message);
    }
  }
  return true;
}

// ===== Группы: не блокируем старт API =====
let groupsList = [];
(async () => {
  try {
    const module = await import('../src/services/groups.js');
    if (module.loadGroups) await module.loadGroups();
    groupsList = module.groups || [];
    console.log(`✅ Загружено групп: ${groupsList.length}`);
  } catch (e) {
    console.error('❌ Ошибка загрузки списка групп:', e.message);
  }
})();


const CLANS = {
  '2': { id: 'leprechaun', name: 'Лепреконы', tag: 'Лепрекон', emoji: '🍀', faculty: 'Экономический' },
  '3': { id: 'golem', name: 'Каменные големы', tag: 'Голем', emoji: '🪨', faculty: 'Архитектурно-строительный' },
  '4': { id: 'elf', name: 'Лесные эльфы', tag: 'Эльф', emoji: '🧝', faculty: 'Агробизнеса' },
  '5': { id: 'werewolf', name: 'Оборотни', tag: 'Оборотень', emoji: '🐺', faculty: 'ВМиЗ' },
  '6': { id: 'dwarf', name: 'Дварфы-изобретатели', tag: 'Дварф', emoji: '⚙️', faculty: 'Инженерно-технологический' },
  '7': { id: 'elemental', name: 'Громовые элементали', tag: 'Элементаль', emoji: '⚡', faculty: 'Электроэнергетический' },
  '8': { id: 'lich', name: 'Личи', tag: 'Лич', emoji: '💀', faculty: 'Аспирантура' }
};
function clanByFaculty(fid) {
  if (fid == null || fid === '') return null;
  return CLANS[String(fid)] || null;
}

const FACULTIES = [
  { id: '2', name: 'Экономический факультет' },
  { id: '3', name: 'Архитектурно-строительный факультет' },
  { id: '4', name: 'Факультет агробизнеса' },
  { id: '5', name: 'Факультет ветеринарной медицины и зоотехнии' },
  { id: '6', name: 'Инженерно-технологический факультет' },
  { id: '7', name: 'Электроэнергетический факультет' },
  { id: '8', name: 'Аспирантура' }
];
const COURSES = ['1', '2', '3', '4'];

function getCurrentDateString() {
  const now = new Date();
  return now.toLocaleDateString('ru-RU').replace(/\./g, '.');
}

// ===== SSE (Server-Sent Events) =====
const sseClients = { 1: new Set(), 2: new Set(), 3: new Set() };

app.get('/api/queue/events/:windowId', (req, res) => {
  const windowId = parseInt(req.params.windowId);
  if (isNaN(windowId) || windowId < 1 || windowId > 3) return res.status(400).end();

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  res.write(': connected\n\n');

  const client = { res };
  sseClients[windowId].add(client);
  console.log(`[SSE] Клиент подключён к окну ${windowId} (всего: ${sseClients[windowId].size})`);

  const heartbeat = setInterval(() => {
    try { res.write(': ping\n\n'); } catch (e) {}
  }, 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    sseClients[windowId].delete(client);
    console.log(`[SSE] Клиент отключён от окна ${windowId} (осталось: ${sseClients[windowId].size})`);
  });
});

function notifyWindow(windowId, data) {
  const clients = sseClients[windowId];
  if (!clients || clients.size === 0) return;
  const message = `data: ${JSON.stringify(data)}\n\n`;
  clients.forEach(client => {
    try { client.res.write(message); } catch (e) { console.error('SSE write error:', e.message); }
  });
  console.log(`[SSE] Уведомление окна ${windowId}:`, data);
}

function broadcastAll(data) {
  [1, 2, 3].forEach(id => notifyWindow(id, data));
}

app.post('/api/internal/notify', express.json(), requireInternalSecret, (req, res) => {
  const { windowId } = req.body || {};
  if (windowId) notifyWindow(parseInt(windowId), { type: 'force-update' });
  else broadcastAll({ type: 'force-update' });
  res.json({ success: true });
});

// ===== Базовые API =====
app.get('/api/test-config', (req, res) => {
  // раньше утекал WEB_API_KEY — больше не отдаём секреты
  res.json({ ok: true, env: process.env.NODE_ENV || 'production' });
});
app.get('/api/faculties', (req, res) => res.json(FACULTIES));
app.get('/api/clans', (req, res) => res.json(Object.values(CLANS)));
app.get('/api/courses', (req, res) => res.json(COURSES));

app.get('/api/get-next-id', async (req, res) => {
  try { res.json({ id: await getNextClientIdFromDB() }); } 
  catch (e) { res.status(500).json({ error: 'Ошибка' }); }
});

// ===== КОНФИГ ЭКРАНА ОЧЕРЕДИ =====

app.get('/api/queue/my-position', async (req, res) => {
  try {
    const clientId = String(req.query.clientId || req.query.client_id || '');
    if (!clientId) return res.status(400).json({ error: 'clientId' });
    const row = await db.get(
      `SELECT id, number, window_id, status FROM appointments
       WHERE client_id = ? AND date(created_at) = date('now') AND status IN ('waiting','called')
       ORDER BY id DESC LIMIT 1`, clientId
    ).catch(() => null);
    if (!row) return res.json({ inQueue: false });
    const ahead = (await db.get(
      `SELECT COUNT(*) as c FROM appointments
       WHERE window_id = ? AND date(created_at) = date('now')
         AND status = 'waiting' AND id < ?`,
      row.window_id, row.id
    ).catch(() => ({ c: 0 })))?.c || 0;
    res.json({ inQueue: true, number: row.number, windowId: row.window_id, ahead, status: row.status });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});
app.get('/api/display-config', async (req, res) => {
  try {
    res.setHeader('X-Display-Config-Backend', 'sqlite-v2');
    const cfg = await loadDisplayConfigFromDb();
    return res.json(cfg);
  } catch (e) {
    console.error('[display-config GET]', e);
    return res.json({ ...defaultDisplayConfig, _backend: 'sqlite-v2-fallback' });
  }
});

// Вход в конструктор (тот же WEB_DEAN_PASSWORD, что admin-shop)
app.post('/api/display-config/login', (req, res) => {
  const auth = assertDeanPassword(req);
  // также пароль из самого конфига (если когда-то сохраняли editorPassword)
  if (!auth.ok) {
    try {
      const cfg = getDisplayConfig();
      const alt = cfg.editorPassword || cfg.password || cfg.adminPassword || '';
      if (alt && passwordsMatch(extractDeanPassword(req), alt)) {
        return res.json({ success: true, source: 'config' });
      }
    } catch (_) {}
  }
  if (auth.ok) return res.json({ success: true, source: 'env' });
  console.warn('[display-login] fail givenLen=%s expectedLen=%s', auth.givenLen, auth.expectedLen);
  return res.status(401).json({
    success: false,
    error: 'Неверный пароль',
    hint: 'len ' + auth.givenLen + '/' + auth.expectedLen + ' — пароль как в admin-shop (WEB_DEAN_PASSWORD)'
  });
});

app.post('/api/display-config', async (req, res) => {
  const auth = assertDeanPassword(req);
  if (!auth.ok) {
    // fallback: пароль из конфига
    let okAlt = false;
    try {
      const cfg0 = getDisplayConfig();
      const alt = cfg0.editorPassword || cfg0.password || cfg0.adminPassword || '';
      if (alt && passwordsMatch(extractDeanPassword(req), alt)) okAlt = true;
    } catch (_) {}
    if (!okAlt) {
      return res.status(401).json({
        success: false,
        error: 'Неверный пароль',
        hint: 'Длина: ' + auth.givenLen + ' / env: ' + auth.expectedLen + '. Тот же пароль, что в admin-shop (WEB_DEAN_PASSWORD).'
      });
    }
  }
  // если прислали только пароль (логин) — не затираем конфиг
  const newCfg = req.body?.config ?? req.body?.cfg ?? req.body?.displayConfig ?? req.body;
  // body целиком может быть конфигом (без обёртки), если нет password-only
  let cfgToSave = null;
  if (newCfg && typeof newCfg === 'object' && (newCfg.colors || newCfg.stickers || newCfg.texts || newCfg.layout || newCfg.features)) {
    cfgToSave = newCfg;
  } else if (req.body?.config && typeof req.body.config === 'object') {
    cfgToSave = req.body.config;
  }
  if (!cfgToSave) {
    return res.json({ success: true, loginOnly: true });
  }
  try {
    const merged = { ...getDisplayConfig(), ...cfgToSave };
    // не храним пароль в открытом конфиге ответа зря — но editorPassword можно
    await saveDisplayConfig(merged);
    broadcastAll({ type: 'config-changed' });
    res.json({ success: true, backend: 'sqlite-v2' });
  } catch (e) {
    console.error('[display-config POST]', e);
    res.status(500).json({
      success: false,
      error: 'Не удалось сохранить конфиг: ' + (e.message || e),
      backend: 'sqlite-v2',
      hint: 'Конфиг пишется в SQLite. Нужен pm2 restart queue (не miniapp).'
    });
  }
});

// ===== Запись на приём (сайт) =====
app.post('/api/appointment', async (req, res) => {
  const { clientId, faculty, course, time, reason } = req.body;
  console.log(`[APPOINTMENT] Запись (сайт): clientId=${clientId}, faculty=${faculty}`);
  if (!clientId || !faculty || !course) return res.status(400).json({ error: 'Не все поля заполнены' });

  if (!time && isLiveQueueClosed()) {
    return res.status(403).json({ error: 'Запись в живую очередь приостановлена (обеденный перерыв). Попробуйте позже.' });
  }

  let windowId = null;
  try {
    const allSettings = await db.all('SELECT window_id, faculties FROM window_settings');
    for (const row of allSettings) {
      if (JSON.parse(row.faculties).includes(faculty)) { windowId = row.window_id; break; }
    }
  } catch (e) { console.error('Ошибка получения настроек окон:', e); }
  if (!windowId) windowId = { '2': 1, '3': 1, '4': 2, '5': 2, '6': 2, '7': 3, '8': 3 }[faculty];
  if (!windowId) return res.status(400).json({ error: 'Факультет не обслуживается' });

  try {
    const today = getCurrentDateString();
    if (time) {
      const existing = await db.get('SELECT COUNT(*) as count FROM appointments WHERE date = ? AND time = ?', today, time);
      if (existing.count > 0) return res.status(409).json({ error: 'Это время уже занято.' });
    }

    await saveAppointment({
      date: today, time: time || '', userName: clientId, faculty, course,
      userId: null, timestamp: Date.now(), reason: reason || 'Консультация', source: 'web'
    });

    await db.run(`INSERT INTO queue (number, faculty_id, status, created_at, window_id) VALUES (?, ?, 'waiting', datetime('now'), ?)`, clientId, faculty, windowId);
    logQueueEvent(`добавлен в очередь ${clientId} (сайт)`);
    broadcastAll({ type: 'new', number: clientId });

    if (config.deanChatId) {
      try { await sendMessage(config.deanChatId, `❄️ Запись на приём (сайт)\n👤 ${clientId}\nФакультет: ${faculty}\nКурс: ${course}\n${time ? 'Время: ' + time : 'Живая очередь'}\nОкно: ${windowId}`); } catch (e) {}
    }
    res.json({ success: true, clientId });
  } catch (error) {
    console.error('Ошибка записи:', error);
    res.status(500).json({ error: 'Внутренняя ошибка' });
  }
});

// ===== Запись из мини-приложения (Деканат) =====
app.post('/api/miniapp/appointment', async (req, res) => {
  const { clientId, faculty, course, time, reason } = req.body;
  if (!clientId || !faculty || !course) return res.status(400).json({ error: 'Не все поля заполнены' });

  if (!time && isLiveQueueClosed()) {
    return res.status(403).json({ error: 'Запись в живую очередь приостановлена (обеденный перерыв). Попробуйте позже.' });
  }

  let windowId = null;
  try {
    const allSettings = await db.all('SELECT window_id, faculties FROM window_settings');
    for (const row of allSettings) {
      if (JSON.parse(row.faculties).includes(faculty)) { windowId = row.window_id; break; }
    }
  } catch (e) {}
  if (!windowId) windowId = { '2': 1, '3': 1, '4': 2, '5': 2, '6': 2, '7': 3, '8': 3 }[faculty];
  if (!windowId) return res.status(400).json({ error: 'Факультет не обслуживается' });

  try {
    const today = getCurrentDateString();
    if (time) {
      const existing = await db.get('SELECT COUNT(*) as count FROM appointments WHERE date = ? AND time = ?', today, time);
      if (existing.count > 0) return res.status(409).json({ error: 'Это время уже занято.' });
    }

    await saveAppointment({
      date: today, time: time || '', userName: clientId, faculty, course,
      userId: null, timestamp: Date.now(), reason: reason || '', source: 'web'
    });
    await db.run(`INSERT INTO queue (number, faculty_id, status, created_at, window_id) VALUES (?, ?, 'waiting', datetime('now'), ?)`, clientId, faculty, windowId);
    
    logQueueEvent(`добавлен в очередь ${clientId} (мини-апп)`);
    broadcastAll({ type: 'new', number: clientId });

    if (config.deanChatId) {
      try { await sendMessage(config.deanChatId, `❄️ Запись на приём\n👤 ${clientId}\nФакультет: ${faculty}\nКурс: ${course}\n${time ? 'Время: ' + time : 'Документ: ' + (reason || '')}\nОкно: ${windowId}`); } catch (e) {}
    }
    res.json({ success: true, clientId });
  } catch (error) {
    console.error('Ошибка записи из мини-приложения:', error);
    res.status(500).json({ error: 'Внутренняя ошибка' });
  }
});

// ===== API справок =====
app.get('/api/documents/active', checkApiKey, async (req, res) => {
  try { res.json(await getActiveDocuments()); } catch (err) { res.status(500).json({ error: 'Ошибка' }); }
});
app.get('/api/documents/issued', checkApiKey, async (req, res) => {
  try { res.json(await getIssuedDocuments()); } catch (err) { res.status(500).json({ error: 'Ошибка' }); }
});
app.put('/api/documents/:id/status', checkApiKey, async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  if (!status || !['в обработке', 'готово'].includes(status)) return res.status(400).json({ error: 'Некорректный статус' });
  try {
    await updateDocumentStatus(Number(id), status);
    if (status === 'готово') {
      const appointment = await db.get('SELECT user_id, reason FROM appointments WHERE id = ?', id);
      if (appointment?.user_id) {
        try { await bot.api.sendMessageToUser(appointment.user_id, `✅ Ваша справка "${appointment.reason}" готова!`); } catch (e) {}
      }
    }
    res.json({ success: true, message: `Статус справки ${id} обновлён на "${status}"` });
  } catch (err) { res.status(500).json({ error: 'Ошибка обновления статуса' }); }
});


async function expireTempRewards(userId) {
  try {
    const expired = await db.all(
      `SELECT * FROM user_temp_rewards WHERE user_id = ? AND expires_at <= datetime('now')`,
      userId
    );
    for (const row of expired) {
      await db.run(`DELETE FROM user_inventory WHERE user_id = ? AND item_id = ?`, userId, row.item_id);
      // снять если надето
      if (row.category === 'frame') {
        await db.run(`UPDATE users SET equipped_frame_id = NULL WHERE user_id = ? AND equipped_frame_id = ?`, userId, row.item_id);
      } else if (row.category === 'prefix') {
        await db.run(`UPDATE users SET equipped_prefix_id = NULL WHERE user_id = ? AND equipped_prefix_id = ?`, userId, row.item_id);
      } else if (row.category === 'nick_style') {
        try { await db.run(`UPDATE users SET equipped_nick_style_id = NULL WHERE user_id = ? AND equipped_nick_style_id = ?`, userId, row.item_id); } catch (_) {}
      }
      await db.run(`DELETE FROM user_temp_rewards WHERE id = ?`, row.id);
    }
  } catch (e) { console.warn('expireTempRewards', e.message); }
}

/** Выдать предмет. days>0 → временный. */
async function grantItemReward(userId, itemId, { days = 0, source = 'reward', autoEquip = true } = {}) {
  if (!userId || !itemId) return null;
  const item = await db.get(`SELECT * FROM shop_items WHERE id = ?`, itemId);
  if (!item) {
    console.warn('grantItemReward: no item', itemId);
    return null;
  }
  const has = await db.get(`SELECT 1 FROM user_inventory WHERE user_id = ? AND item_id = ?`, userId, itemId);
  if (!has) {
    await db.run(`INSERT INTO user_inventory (user_id, item_id) VALUES (?, ?)`, userId, itemId);
  }
  if (days > 0) {
    await db.run(
      `INSERT INTO user_temp_rewards (user_id, item_id, category, source, expires_at)
       VALUES (?, ?, ?, ?, datetime('now', ?))`,
      userId, itemId, item.category || null, source, `+${parseInt(days, 10)} days`
    );
  }
  if (autoEquip) {
    if (item.category === 'frame') await db.run(`UPDATE users SET equipped_frame_id = ? WHERE user_id = ?`, itemId, userId);
    else if (item.category === 'prefix') await db.run(`UPDATE users SET equipped_prefix_id = ? WHERE user_id = ?`, itemId, userId);
    else if (item.category === 'nick_style') {
      try { await db.run(`UPDATE users SET equipped_nick_style_id = ? WHERE user_id = ?`, itemId, userId); } catch (_) {}
    }
  }
  return { itemId, category: item.category, days, name: item.name };
}


// ===== API очереди =====
app.get('/api/queue-all', async (req, res) => {
  try {
    if (isLiveQueueClosed()) {
      return res.json({ isLunch: true, called: [], totalWaiting: 0 });
    }

    const called = await db.all(`SELECT number, window_id, called_at FROM queue WHERE status = 'called' ORDER BY called_at DESC LIMIT 6`);
    const total = await db.get(`SELECT COUNT(*) as count FROM queue WHERE status = 'waiting'`);
    res.json({ isLunch: false, called, totalWaiting: total ? total.count : 0 });
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

app.get('/api/queue/:windowId', async (req, res) => {
  const windowId = parseInt(req.params.windowId);
  if (isNaN(windowId)) return res.status(400).json({ error: 'Неверный ID окна' });
  try {
    const current = await db.get(`SELECT number FROM queue WHERE window_id = ? AND status = 'called' ORDER BY called_at DESC LIMIT 1`, windowId);
    const nextRows = await db.all(`SELECT number FROM queue WHERE window_id = ? AND status = 'waiting' ORDER BY created_at ASC LIMIT 9`, windowId);
    const totalRow = await db.get(`SELECT COUNT(*) as cnt FROM queue WHERE window_id = ? AND status = 'waiting'`, windowId);
    const nextList = nextRows.map(r => r.number);
    res.json({ current: current ? current.number : null, next: nextList[0] || null, nextList: nextList, totalWaiting: totalRow ? totalRow.cnt : 0 });
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

// ===== Вызов следующего =====
app.post('/api/queue/next/:windowId', async (req, res) => {
  const windowId = parseInt(req.params.windowId);
  if (isNaN(windowId)) return res.status(400).json({ error: 'Неверный ID окна' });

  const { test } = req.body || {};
  // если пароль передан — проверяем; пустой на next иногда для внутренних вызовов — оставим строгую проверку
  const authNext = assertDeanPassword(req, windowId);
  if (!authNext.ok) return res.status(401).json({ success: false, error: 'Неверный пароль', hint: 'len ' + authNext.givenLen + '/' + authNext.expectedLen });
  if (test) return res.json({ success: true });

  try {
    await db.run(`UPDATE queue SET status = 'completed', completed_at = datetime('now') WHERE window_id = ? AND status = 'called'`, windowId);
    const next = await db.get(`SELECT * FROM queue WHERE window_id = ? AND status = 'waiting' ORDER BY created_at ASC LIMIT 1`, windowId);
    if (next) {
      await db.run(`UPDATE queue SET status = 'called', called_at = datetime('now') WHERE id = ?`, next.id);
      logQueueEvent(`вызван ${next.number} к окну ${windowId}`);
      broadcastAll({ type: 'called', number: next.number });
      res.json({ success: true, called: { number: next.number, id: next.id } });
    } else {
      broadcastAll({ type: 'called', number: null });
      res.json({ success: true, called: null });
    }
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

// ===== Сброс очереди =====
app.post('/api/queue/reset/:windowId', async (req, res) => {
  const windowId = parseInt(req.params.windowId);
  if (isNaN(windowId)) return res.status(400).json({ error: 'Неверный ID окна' });
  const authReset = assertDeanPassword(req, windowId);
  if (!authReset.ok) return res.status(401).json({ success: false, error: 'Неверный пароль', hint: 'len ' + authReset.givenLen + '/' + authReset.expectedLen });
  try {
    await db.run(`UPDATE queue SET status = 'waiting', called_at = NULL, completed_at = NULL WHERE window_id = ? AND status IN ('called', 'completed')`, windowId);
    logQueueEvent(`сброшена очередь окна ${windowId}`);
    broadcastAll({ type: 'reset' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

// ===== Настройки факультетов окна =====
app.get('/api/window/faculties/:windowId', async (req, res) => {
  const windowId = parseInt(req.params.windowId);
  if (isNaN(windowId)) return res.status(400).json({ error: 'Неверный ID окна' });
  try {
    const row = await db.get('SELECT faculties FROM window_settings WHERE window_id = ?', windowId);
    if (!row) return res.json({ faculties: [] });
    res.json({ faculties: JSON.parse(row.faculties) });
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

app.post('/api/window/faculties/:windowId', async (req, res) => {
  const windowId = parseInt(req.params.windowId);
  if (isNaN(windowId)) return res.status(400).json({ error: 'Неверный ID окна' });
  const authFac = assertDeanPassword(req, windowId);
  if (!authFac.ok) return res.status(401).json({ success: false, error: 'Неверный пароль', hint: 'len ' + authFac.givenLen + '/' + authFac.expectedLen });
  if (!Array.isArray(req.body.faculties)) return res.status(400).json({ success: false, error: 'faculties должен быть массивом' });
  try {
    await db.run(`INSERT OR REPLACE INTO window_settings (window_id, faculties) VALUES (?, ?)`, windowId, JSON.stringify(req.body.faculties));
    console.log(`[WINDOW] Сохранены настройки для окна ${windowId}: ${req.body.faculties.join(', ')}`);
    broadcastAll({ type: 'faculties-changed' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

// ===== Конфигурация нижних блоков очереди =====
app.get('/api/queue-config', async (req, res) => {
  try {
    const row = await db.get('SELECT config FROM queue_config WHERE id = 1');
    if (!row) return res.json(defaultQueueConfig);
    res.json(JSON.parse(row.config));
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

app.post('/api/queue-config/verify', (req, res) => {
  const auth = assertDeanPassword(req);
  if (auth.ok) res.json({ success: true });
  else res.status(401).json({
    success: false,
    error: 'Неверный пароль',
    hint: 'len in=' + auth.givenLen + ' env=' + auth.expectedLen + ' (тот же, что admin-shop)'
  });
});

app.post('/api/queue-config', async (req, res) => {
  const cfg = req.body?.config ?? req.body?.cfg;
  const auth = assertDeanPassword(req);
  if (!auth.ok) {
    return res.status(401).json({ success: false, error: 'Неверный пароль', hint: 'len ' + auth.givenLen + '/' + auth.expectedLen });
  }
  if (!cfg || typeof cfg !== 'object') return res.status(400).json({ success: false, error: 'config должен быть объектом' });
  try {
    await db.run('INSERT OR REPLACE INTO queue_config (id, config) VALUES (1, ?)', JSON.stringify(cfg));
    broadcastAll({ type: 'config-changed' });
    console.log('[CONFIG] Конфигурация очереди сохранена');
    res.json({ success: true });
  } catch (e) { res.status(500).json({ success: false, error: 'Ошибка сервера' }); }
});

// ===== Записи на сегодня (бот) =====
app.get('/api/today-appointments/:windowId', async (req, res) => {
  const windowId = parseInt(req.params.windowId);
  if (isNaN(windowId) || windowId < 1 || windowId > 3) return res.status(400).json({ error: 'Неверный ID окна' });
  try {
    const today = new Date().toISOString().slice(0, 10);
    const todayStr = today.split('-').reverse().join('.');
    const appointments = await db.all(`SELECT * FROM appointments WHERE date = ? AND source = 'bot' ORDER BY time`, todayStr);
    const settings = await db.all('SELECT window_id, faculties FROM window_settings');
    const windowMap = {};
    for (const row of settings) { for (const f of JSON.parse(row.faculties)) windowMap[f] = row.window_id; }
    const fallbackMap = { '2': 1, '3': 1, '4': 2, '5': 2, '6': 2, '7': 3, '8': 3 };
    const result = appointments.filter(a => (windowMap[a.faculty] || fallbackMap[a.faculty]) === windowId);
    res.json(result);
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

// ===== Свободные слоты =====
app.get('/api/available-slots', async (req, res) => {
  try {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const todayStr = today.split('-').reverse().join('.');
    const appointments = await db.all('SELECT time FROM appointments WHERE date = ?', todayStr);
    const bookedTimes = appointments.map(a => a.time);

    const allSlots = [];
    const currentTimeStr = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;

    for (let hour = 8; hour < 17; hour++) {
      for (let minute = 0; minute < 60; minute += 15) {
        if (hour === 8 && minute < 30) continue;
        const time = `${hour.toString().padStart(2, '0')}:${minute.toString().padStart(2, '0')}`;
        
        if (time >= '10:55' && time < '11:00') continue;
        if (time >= '11:55' && time < '13:00') continue;
        
        if (!bookedTimes.includes(time) && time > currentTimeStr) {
          allSlots.push(time);
        }
      }
    }
    res.json(allSlots);
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

// ===== Аутентификация деканата =====
app.post('/api/dean/login', (req, res) => {
  const windowId = req.body?.windowId ?? req.body?.window_id ?? null;
  const auth = assertDeanPassword(req, windowId);
  if (auth.ok) res.json({ success: true });
  else res.status(401).json({
    success: false,
    error: 'Неверный пароль',
    hint: 'len ' + auth.givenLen + '/' + auth.expectedLen + '. Используй WEB_DEAN_PASSWORD (как в admin-shop)'
  });
});

app.post('/api/dean/auth', (req, res) => {
  const windowId = req.body?.windowId ?? req.body?.window_id ?? null;
  const auth = assertDeanPassword(req, windowId);
  if (auth.ok) res.json({ success: true });
  else res.status(401).json({
    success: false,
    error: 'Неверный пароль',
    hint: 'len ' + auth.givenLen + '/' + auth.expectedLen
  });
});

// ==========================================
// ===== МАГАЗИН И АКАДЕМКОИНЫ =====
// ==========================================

app.post('/api/miniapp/save-profile', async (req, res) => {
  const { userId, faculty_id, course } = req.body;
  if (!userId || !faculty_id || !course) return res.status(400).json({ error: 'Все поля обязательны' });
  try {
    await updateUserData(parseInt(userId), { faculty_id, course });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Ошибка сохранения' }); }
});

app.get('/api/miniapp/shop', async (req, res) => {
  const userId = parseInt(req.query.user_id);
  try {
    const items = await db.all(`SELECT * FROM shop_items WHERE is_active = 1 AND id NOT LIKE 'bg_u%' AND (id = 'bg_custom_make' OR id NOT LIKE 'bg_custom_%') ORDER BY category, price`);
    let purchaseCounts = {};
    if (userId) {
      const purchases = await db.all(`SELECT item_id, COUNT(*) as cnt FROM user_purchases WHERE user_id = ? GROUP BY item_id`, userId);
      for (const p of purchases) purchaseCounts[p.item_id] = p.cnt;
    }
    const enriched = [];
    for (const item of items) {
      let metadata = {};
      try { metadata = item.metadata ? JSON.parse(item.metadata) : {}; } catch (_) { metadata = {}; }
      if (item.category === 'profile_bg') {
        const bgKey = metadata.bg_id || String(item.id || '').replace(/^bg_/, '');
        try {
          let row = bgKey ? await db.get('SELECT id, name, css, image_url FROM profile_bgs WHERE id = ?', bgKey) : null;
          if (!row && item.name) {
            const nm = String(item.name).replace(/^Фон:\s*/i, '').trim();
            row = await db.get('SELECT id, name, css, image_url FROM profile_bgs WHERE name = ? OR id = ?', nm, nm);
          }
          if (row) {
            if (row.image_url) metadata.image_url = row.image_url;
            if (row.css && !metadata.css) metadata.css = row.css;
            if (!metadata.bg_id) metadata.bg_id = row.id;
          }
        } catch (_) {}
        if (!item.image_url && metadata.image_url) item.image_url = metadata.image_url;
        // если в shop_items.image_url уже есть — в metadata тоже
        if (item.image_url && !metadata.image_url) metadata.image_url = item.image_url;
      }
      enriched.push({
        ...item,
        metadata,
        purchasedCount: purchaseCounts[item.id] || 0,
        canBuy: (item.max_per_user === 0 || (purchaseCounts[item.id] || 0) < item.max_per_user)
      });
    }
    res.json(enriched);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Ошибка сервера' }); }
});

app.post('/api/miniapp/buy', async (req, res) => {
  const { userId, itemId } = req.body;
  if (!userId || !itemId) return res.status(400).json({ error: 'Не переданы параметры' });
  try {
    await db.run('BEGIN IMMEDIATE TRANSACTION');
    const user = await db.get('SELECT * FROM users WHERE user_id = ?', userId);
    if (!user) { await db.run('ROLLBACK'); return res.status(404).json({ error: 'Пользователь не найден' }); }
    const item = await db.get('SELECT * FROM shop_items WHERE id = ? AND is_active = 1', itemId);
    if (!item) { await db.run('ROLLBACK'); return res.status(404).json({ error: 'Товар не найден' }); }
    if (item.max_per_user > 0) {
      const cnt = await db.get('SELECT COUNT(*) as c FROM user_purchases WHERE user_id = ? AND item_id = ?', userId, itemId);
      if (cnt.c >= item.max_per_user) { await db.run('ROLLBACK'); return res.status(400).json({ error: 'Лимит покупок исчерпан' }); }
    }
    if ((user.coins || 0) < item.price) { await db.run('ROLLBACK'); return res.status(400).json({ error: 'Недостаточно АК' }); }
    await db.run('UPDATE users SET coins = coins - ? WHERE user_id = ?', item.price, userId);
    await db.run('INSERT INTO user_purchases (user_id, item_id) VALUES (?, ?)', userId, itemId);
    await db.run('INSERT INTO user_inventory (user_id, item_id) VALUES (?, ?)', userId, itemId);
    await db.run('INSERT INTO coin_transactions (user_id, amount, reason) VALUES (?, ?, ?)', userId, -item.price, `Покупка: ${item.name}`);
    
    if (item.category === 'frame' && !user.equipped_frame_id) {
      await db.run('UPDATE users SET equipped_frame_id = ? WHERE user_id = ?', itemId, userId);
    }
    if (item.category === 'prefix' && !user.equipped_prefix_id) {
      await db.run('UPDATE users SET equipped_prefix_id = ? WHERE user_id = ?', itemId, userId);
    }
    if (item.category === 'nick_style' && !user.equipped_nick_style_id) {
      try { await db.run('UPDATE users SET equipped_nick_style_id = ? WHERE user_id = ?', itemId, userId); } catch (_) {}
    }
    if (item.category === 'profile_bg') {
      try {
        let meta = {};
        try { meta = item.metadata ? JSON.parse(item.metadata) : {}; } catch (_) {}
        const bgId = meta.bg_id || itemId;
        await db.run(
          `INSERT INTO profile_settings (user_id, bg_id, updated_at) VALUES (?, ?, datetime('now'))
           ON CONFLICT(user_id) DO UPDATE SET bg_id = excluded.bg_id, updated_at = datetime('now')`,
          userId, bgId
        );
      } catch (e) { console.warn('auto equip bg', e.message); }
    }
    await db.run('COMMIT');
    const newBal = (await db.get('SELECT coins FROM users WHERE user_id = ?', userId)).coins;
    res.json({ success: true, newBalance: newBal, item: item.name });
  } catch (e) { try { await db.run('ROLLBACK'); } catch (e2) {} console.error(e); res.status(500).json({ error: 'Ошибка сервера' }); }
});

async function readUserStatus(userId) {
  try {
    const u = await db.get(`SELECT custom_status FROM users WHERE user_id = ?`, userId);
    if (u && u.custom_status != null && String(u.custom_status).trim() !== '') {
      return String(u.custom_status).replace(/[<>]/g, '').slice(0, 40);
    }
  } catch (_) {}
  try {
    const ps = await db.get(`SELECT status FROM profile_settings WHERE user_id = ?`, userId);
    if (ps && ps.status) return String(ps.status).replace(/[<>]/g, '').slice(0, 40);
  } catch (_) {}
  return '';
}

async function writeUserStatus(userId, status) {
  status = String(status || '').replace(/[<>]/g, '').trim().slice(0, 40);
  // primary: users.custom_status (не затирается витриной/фоном)
  try {
    await db.run(`UPDATE users SET custom_status = ? WHERE user_id = ?`, status, userId);
  } catch (e) {
    try {
      await db.exec(`ALTER TABLE users ADD COLUMN custom_status TEXT`);
      await db.run(`UPDATE users SET custom_status = ? WHERE user_id = ?`, status, userId);
    } catch (e2) {
      console.warn('writeUserStatus users', e2.message);
    }
  }
  // mirror into profile_settings
  try {
    await db.exec(`ALTER TABLE profile_settings ADD COLUMN status TEXT`);
  } catch (_) {}
  try {
    const existing = await db.get(`SELECT user_id FROM profile_settings WHERE user_id = ?`, userId);
    if (existing) {
      await db.run(
        `UPDATE profile_settings SET status = ?, updated_at = datetime('now') WHERE user_id = ?`,
        status, userId
      );
    } else {
      await db.run(
        `INSERT INTO profile_settings (user_id, status, showcase, updated_at)
         VALUES (?, ?, '[]', datetime('now'))`,
        userId, status
      );
    }
  } catch (e) {
    console.warn('writeUserStatus profile_settings', e.message);
  }
  return status;
}

app.get('/api/miniapp/coins-profile', async (req, res) => {
  // ниже после userId
  const userId = parseInt(req.query.user_id);
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  try {
    // аналитика миниаппы + last_seen
    try { await db.run(`UPDATE users SET last_seen = datetime('now') WHERE user_id = ?`, userId); } catch (_) {}

    const user = await db.get(`SELECT * FROM users WHERE user_id = ?`, userId);
    if (!user) return res.json({ user: null, clan: null });

    const clan = clanByFaculty(user?.faculty_id);
    const refCount = await db.get('SELECT COUNT(*) as cnt FROM users WHERE referred_by = ?', userId);
    const myRefCode = await ensureRefCode(userId);
    const refLink = buildRefLink(myRefCode);

    
    const safeParse = (v) => {
      if (!v) return {};
      if (typeof v === 'object') return v;
      try { return JSON.parse(v); } catch { return {}; }
    };
    let inventory = await db.all(`SELECT ui.*, si.name, si.icon, si.image_url, si.category, si.metadata, si.description FROM user_inventory ui JOIN shop_items si ON si.id = ui.item_id WHERE ui.user_id = ? ORDER BY ui.purchased_at DESC`, userId);
    inventory = await Promise.all((inventory || []).map(async (it) => {
      let metadata = {};
      try { metadata = it.metadata ? JSON.parse(it.metadata) : {}; } catch (_) {}
      if (it.category === 'profile_bg') {
        const bgKey = metadata.bg_id || String(it.item_id || it.id || '').replace(/^bg_/, '');
        try {
          const row = bgKey ? await db.get('SELECT css, image_url FROM profile_bgs WHERE id = ?', bgKey) : null;
          if (row) {
            if (row.image_url) metadata.image_url = row.image_url;
            if (row.css && !metadata.css) metadata.css = row.css;
          }
        } catch (_) {}
        if (!it.image_url && metadata.image_url) it.image_url = metadata.image_url;
      }
      let expires_at = null;
      try {
        const tr = await db.get(
          `SELECT expires_at FROM user_temp_rewards WHERE user_id = ? AND item_id = ? ORDER BY expires_at DESC LIMIT 1`,
          userId, it.item_id || it.id
        );
        expires_at = tr?.expires_at || null;
      } catch (_) {}
      return { ...it, metadata, item_id: it.item_id || it.id, expires_at, is_temporary: !!expires_at };
    }));
    const purchases = await db.all(`SELECT up.purchased_at, si.name, si.icon, si.image_url, si.price, si.category FROM user_purchases up JOIN shop_items si ON si.id = up.item_id WHERE up.user_id = ? ORDER BY up.purchased_at DESC LIMIT 50`, userId);

    const totalUsers = (await db.get('SELECT COUNT(*) as cnt FROM users')).cnt || 1;
    let achievements = [];
    try {
      achievements = await db.all(`
        SELECT a.*, COALESCE(ua.earned_at, ua.awarded_at) as earned_at,
        (SELECT COUNT(*) FROM user_achievements WHERE achievement_id = a.id) as owners_count
        FROM user_achievements ua
        JOIN achievements a ON a.id = ua.achievement_id
        WHERE ua.user_id = ?
        ORDER BY COALESCE(ua.earned_at, ua.awarded_at) DESC
      `, userId);
    } catch (e1) {
      try {
        achievements = await db.all(`
          SELECT a.*, ua.awarded_at as earned_at,
          (SELECT COUNT(*) FROM user_achievements WHERE achievement_id = a.id) as owners_count
          FROM user_achievements ua
          JOIN achievements a ON a.id = ua.achievement_id
          WHERE ua.user_id = ?
          ORDER BY ua.awarded_at DESC
        `, userId);
      } catch (e2) {
        try {
          achievements = await db.all(`
            SELECT a.*,
            (SELECT COUNT(*) FROM user_achievements WHERE achievement_id = a.id) as owners_count
            FROM user_achievements ua
            JOIN achievements a ON a.id = ua.achievement_id
            WHERE ua.user_id = ?
          `, userId);
        } catch (e3) { console.warn('achievements query', e3.message); achievements = []; }
      }
    }

    const achievementsWithPercent = achievements.map(a => ({
      ...a,
      id: a.id,
      name: a.title || a.name || a.id,
      title: String(a.title || a.name || a.id || '').replace(/[<>]/g, '').slice(0, 120),
      icon: sanitizeIcon(a.icon || '🏆'),
      description: String(a.description || '').replace(/[<>]/g, '').slice(0, 300),
      color: a.color || '#f5c542',
      percent: Math.round((a.owners_count / totalUsers) * 100)
    }));

    let frame = null, prefix = null;
    if (user.equipped_frame_id) frame = await db.get('SELECT * FROM shop_items WHERE id = ?', user.equipped_frame_id);
    if (user.equipped_prefix_id) prefix = await db.get('SELECT * FROM shop_items WHERE id = ?', user.equipped_prefix_id);
    let nickStyle = null;
    if (user.equipped_nick_style_id) nickStyle = await db.get('SELECT * FROM shop_items WHERE id = ?', user.equipped_nick_style_id);
    
    res.json({
      clan,
      user: {
        ...user,
        nickname: user.nickname || user.full_name || user.name || `Студент ${userId}`,
        ref_code: myRefCode,
        ref_link: refLink,
        referred_by: user.referred_by || null,
        custom_status: await readUserStatus(userId).catch(() => user.custom_status || '')
      },
      status: await readUserStatus(userId).catch(() => user.custom_status || ''),
      inventory: inventory.map(i => ({ ...i, metadata: safeParse(i.metadata) })),
      equippedFrame: frame ? { ...frame, metadata: safeParse(frame.metadata) } : null,
      equippedPrefix: prefix ? { ...prefix, metadata: safeParse(prefix.metadata) } : null,
      equippedNickStyle: nickStyle ? { ...nickStyle, metadata: safeParse(nickStyle.metadata) } : null,
      purchases,
      achievements: achievementsWithPercent,
      refCount: refCount.cnt,
      bg_id: (await (async () => {
        const row = await db.get('SELECT bg_id FROM profile_settings WHERE user_id = ?', userId).catch(() => null);
        return row?.bg_id || 'none';
      })()),
      ...(await (async () => {
        try {
          const row = await db.get('SELECT bg_id FROM profile_settings WHERE user_id = ?', userId);
          const bgId = row?.bg_id;
          if (!bgId || bgId === 'none') return { bg_image: null, bg_css: null };
          // reuse same resolution as public-profile
          const ids = [...new Set([bgId, String(bgId).replace(/^bg_/, ''), String(bgId).startsWith('bg_') ? bgId : ('bg_' + bgId)])];
          for (const id of ids) {
            const pb = await db.get('SELECT css, image_url FROM profile_bgs WHERE id = ?', id).catch(() => null);
            if (pb && (pb.css || pb.image_url)) return { bg_image: pb.image_url || null, bg_css: pb.css || null };
          }
          for (const id of ids) {
            const it = await db.get('SELECT image_url, metadata FROM shop_items WHERE id = ?', id).catch(() => null);
            if (!it) continue;
            let meta = {};
            try { meta = it.metadata ? JSON.parse(it.metadata) : {}; } catch { meta = {}; }
            const image = it.image_url || meta.image_url || meta.url || null;
            const css = meta.css || null;
            if (image || css) return { bg_image: image, bg_css: css };
            if (meta.bg_id) {
              const pb = await db.get('SELECT css, image_url FROM profile_bgs WHERE id = ?', meta.bg_id).catch(() => null);
              if (pb) return { bg_image: pb.image_url || null, bg_css: pb.css || null };
            }
          }
          return { bg_image: null, bg_css: null };
        } catch { return { bg_image: null, bg_css: null }; }
      })())
    });
  } catch (e) { console.error(e); res.status(500).json({ error: 'Ошибка сервера' }); }
});

app.post('/api/miniapp/equip', async (req, res) => {
  const { userId, itemId, type } = req.body;
  if (!userId || !itemId || !type) return res.status(400).json({ error: 'Не переданы параметры' });
  try {
    const has = await db.get('SELECT 1 FROM user_inventory WHERE user_id = ? AND item_id = ?', userId, itemId);
    if (!has) return res.status(400).json({ error: 'Предмета нет в инвентаре' });
    if (type === 'frame') await db.run('UPDATE users SET equipped_frame_id = ? WHERE user_id = ?', itemId, userId);
    else if (type === 'prefix') await db.run('UPDATE users SET equipped_prefix_id = ? WHERE user_id = ?', itemId, userId);
    else if (type === 'profile_bg') {
      const item = await db.get('SELECT * FROM shop_items WHERE id = ?', itemId);
      let meta = {};
      try { meta = item?.metadata ? JSON.parse(item.metadata) : {}; } catch (_) {}
      // всегда itemId — так проще найти image_url в shop_items
      const bgId = itemId;
      await db.run(
        `INSERT INTO profile_settings (user_id, bg_id, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(user_id) DO UPDATE SET bg_id = excluded.bg_id, updated_at = datetime('now')`,
        userId, bgId
      );
      return res.json({ success: true, bg_id: bgId, image_url: item?.image_url || meta.image_url || null, css: meta.css || null });
    }
    else if (type === 'nick_style') {
      try { await db.exec(`ALTER TABLE users ADD COLUMN equipped_nick_style_id TEXT`); } catch (_) {}
      await db.run('UPDATE users SET equipped_nick_style_id = ? WHERE user_id = ?', itemId, userId);
      const item = await db.get('SELECT metadata, category FROM shop_items WHERE id = ?', itemId);
      let nick_style = null;
      let nick_style_meta = {};
      try {
        const m = item?.metadata ? (typeof item.metadata === 'string' ? JSON.parse(item.metadata) : item.metadata) : {};
        nick_style_meta = m;
        nick_style = m.gradient ? m : (m.style || null);
      } catch (_) {}
      return res.json({ success: true, nick_style, nick_style_meta, equipped_nick_style_id: itemId });
    } else return res.status(400).json({ error: 'Неверный тип' });
    res.json({ success: true });
  } catch (e) { console.error('equip:', e); res.status(500).json({ error: e.message || 'Ошибка сервера' }); }
});

app.post('/api/miniapp/unequip', async (req, res) => {
  const { userId, type } = req.body;
  if (!userId || !type) return res.status(400).json({ error: 'Не переданы параметры' });
  try {
    if (type === 'frame') await db.run('UPDATE users SET equipped_frame_id = NULL WHERE user_id = ?', userId);
    else if (type === 'prefix') await db.run('UPDATE users SET equipped_prefix_id = NULL WHERE user_id = ?', userId);
    else if (type === 'profile_bg') {
      await db.run(
        `INSERT INTO profile_settings (user_id, bg_id, updated_at) VALUES (?, 'none', datetime('now'))
         ON CONFLICT(user_id) DO UPDATE SET bg_id = 'none', updated_at = datetime('now')`,
        userId
      );
      return res.json({ success: true, bg_id: 'none' });
    }
    else if (type === 'nick_style') {
      try { await db.run('UPDATE users SET equipped_nick_style_id = NULL WHERE user_id = ?', userId); }
      catch (e) { return res.status(500).json({ error: 'Колонка стиля ника ещё не создана, перезапусти сервер' }); }
    } else return res.status(400).json({ error: 'Неверный тип' });
    res.json({ success: true });
  } catch (e) { console.error('unequip:', e); res.status(500).json({ error: e.message || 'Ошибка сервера' }); }
});

app.post('/api/miniapp/update-profile', requireMiniappAuth, async (req, res) => {
  const userId = req.authUserId ? String(req.authUserId) : null;
  if (!userId) {
    // fallback only if this route is not behind requireMiniappAuth
    const uid = resolveAuthUserId(req);
    if (!uid) return res.status(401).json({ error: 'auth_required' });
  }
  const uid = String(req.authUserId || resolveAuthUserId(req));
  try {
    if (req.body?.nickname !== undefined) {
      const nick = String(req.body.nickname).replace(/[<>]/g, '').trim().slice(0, 48);
      await db.run('UPDATE users SET nickname = ? WHERE user_id = ?', nick, uid);
    }
    if (req.body?.avatarUrl !== undefined || req.body?.avatar_url !== undefined) {
      const av = sanitizeMediaUrl(req.body.avatarUrl ?? req.body.avatar_url, { allowDataImage: true, maxDataLen: 900000 });
      if (av) await db.run('UPDATE users SET avatar_url = ? WHERE user_id = ?', av, uid);
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});


// ===== Ежедневки + реф-квесты + публичный профиль + кубок =====

async function getDailyQuestDefs() {
  try {
    const rows = await db.all(`SELECT * FROM quest_defs WHERE is_active = 1 AND (quest_type = 'daily' OR quest_type IS NULL) ORDER BY sort_order, id`);
    if (rows && rows.length) {
      return rows.map(r => ({
        id: r.id,
        title: r.title,
        desc: r.description || '',
        reward: r.reward || 0,
        reward_item_id: r.reward_item_id || null,
        reward_days: r.reward_days || 0,
        auto: !!r.auto_complete,
        trigger_key: r.trigger_key || r.id,
        icon: r.icon || '📋'
      }));
    }
  } catch (e) { console.warn('getDailyQuestDefs', e.message); }
  return [
    { id: 'open_miniapp', title: 'Зайти в академию', desc: 'Открыть миниапп', reward: 15, auto: true, icon: '🏠' },
    { id: 'view_schedule', title: 'Посмотреть расписание', desc: 'Открыть расписание', reward: 20, auto: false, icon: '📅' },
    { id: 'spin_wheel', title: 'Крутануть колесо', desc: 'Одна крутка за день', reward: 10, auto: false, icon: '🎰' },
  ];
}

const DAILY_QUESTS_FALLBACK = [
  { id: 'open_miniapp', title: 'Зайти в академию', desc: 'Открыть миниапп', reward: 15, auto: true, icon: '🏠' },
  { id: 'view_schedule', title: 'Посмотреть расписание', desc: 'Открыть расписание', reward: 20, auto: false, icon: '📅' },
  { id: 'spin_wheel', title: 'Крутануть колесо', desc: 'Одна крутка за день', reward: 10, auto: false, icon: '🎰' },
];

const REF_MILESTONES = [
  { need: 1, reward: 50, title: 'Первый друг', reward_type: 'coins' },
  { need: 3, title: 'Трио', reward_type: 'temp_prefix', reward_value: 'RECRUIT', days: 7, price: 100 },
  { need: 5, title: 'Десант', reward_type: 'temp_frame', reward_value: 'gold_ring', days: 7, coins: 150 },
  { need: 10, title: 'Легенда набора', reward_type: 'temp_prefix', reward_value: 'LEGEND', days: 14, coins: 300 },
];

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function weekKey(d = new Date()) {
  const dt = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = dt.getUTCDay() || 7;
  dt.setUTCDate(dt.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(dt.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((dt - yearStart) / 86400000) + 1) / 7);
  return dt.getUTCFullYear() + '-W' + String(weekNo).padStart(2, '0');
}

app.get('/api/miniapp/quests', async (req, res) => {
  const userId = parseInt(req.query.user_id, 10);
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  try {
    const day = todayKey();
    const DAILY_QUESTS = await getDailyQuestDefs();
    // auto complete open_miniapp / auto quests
    for (const q of DAILY_QUESTS.filter(x => x.auto)) {
      await db.run(
        `INSERT INTO daily_progress (user_id, day, quest_id, done) VALUES (?, ?, ?, 1)
         ON CONFLICT(user_id, day, quest_id) DO UPDATE SET done = 1`,
        userId, day, q.id
      );
    }
    const rows = await db.all(
      `SELECT quest_id, done, claimed FROM daily_progress WHERE user_id = ? AND day = ?`,
      userId, day
    );
    const map = Object.fromEntries(rows.map(r => [r.quest_id, r]));
    const daily = DAILY_QUESTS.map(q => ({
      ...q,
      done: !!(map[q.id]?.done),
      claimed: !!(map[q.id]?.claimed)
    }));
    const refCount = (await db.get(`SELECT COUNT(*) as c FROM users WHERE referred_by = ?`, userId))?.c || 0;
    const claimedMs = await db.all(`SELECT milestone FROM referral_rewards_claimed WHERE user_id = ?`, userId);
    const claimedSet = new Set(claimedMs.map(x => x.milestone));
    const referrals = [];
    for (const m of REF_MILESTONES) {
      const row = {
        ...m,
        progress: refCount,
        completed: refCount >= m.need,
        claimed: claimedSet.has(m.need),
        preview_image: null
      };
      if (m.reward_type === 'temp_frame' || m.reward_type === 'frame') {
        try {
          const fr = await db.get(
            `SELECT image_url, metadata FROM shop_items WHERE id = ? OR id = ? LIMIT 1`,
            m.reward_value, 'frame_' + m.reward_value
          );
          if (fr?.image_url) row.preview_image = fr.image_url;
          else if (fr?.metadata) {
            let meta = {};
            try { meta = typeof fr.metadata === 'string' ? JSON.parse(fr.metadata) : fr.metadata; } catch (_) {}
            row.preview_image = meta.image_url || meta.url || null;
          }
        } catch (_) {}
      }
      referrals.push(row);
    }
    res.json({ daily, referrals, refCount, day });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/quests/complete', async (req, res) => {
  const userId = authUid(req);
  const questId = String(req.body?.questId || req.body?.quest_id || '');
  if (!userId || !questId) return res.status(400).json({ error: 'bad request' });
  try {
    const day = todayKey();
    const DAILY_QUESTS = await getDailyQuestDefs();
    const def = DAILY_QUESTS.find(q => q.id === questId);
    if (!def) return res.status(400).json({ error: 'unknown quest' });
    await db.run(
      `INSERT INTO daily_progress (user_id, day, quest_id, done) VALUES (?, ?, ?, 1)
       ON CONFLICT(user_id, day, quest_id) DO UPDATE SET done = 1`,
      userId, day, questId
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/quests/claim', async (req, res) => {
  const userId = authUid(req);
  const questId = String(req.body?.questId || req.body?.quest_id || '');
  if (!userId || !questId) return res.status(400).json({ error: 'bad request' });
  try {
    const day = todayKey();
    const DAILY_QUESTS = await getDailyQuestDefs();
    const def = DAILY_QUESTS.find(q => q.id === questId);
    if (!def) return res.status(400).json({ error: 'unknown' });
    const row = await db.get(
      `SELECT done, claimed FROM daily_progress WHERE user_id = ? AND day = ? AND quest_id = ?`,
      userId, day, questId
    );
    if (!row?.done) return res.status(400).json({ error: 'Сначала выполни задание' });
    if (row.claimed) return res.status(400).json({ error: 'Уже получено' });
    await db.run(`UPDATE daily_progress SET claimed = 1 WHERE user_id = ? AND day = ? AND quest_id = ?`, userId, day, questId);
    const coinReward = Number(def.reward) || 0;
    const coins = await addCoins(userId, coinReward, 'daily:' + questId);
    let itemGrant = null;
    const rewardItem = def.reward_item_id || def.rewardItemId;
    const rewardDays = parseInt(def.reward_days || def.rewardDays || 0, 10) || 0;
    if (rewardItem) {
      itemGrant = await grantItemReward(userId, rewardItem, { days: rewardDays, source: 'quest:' + questId, autoEquip: true });
    }
    res.json({ ok: true, reward: coinReward, coins, item: itemGrant });
  } catch (e) {
    console.error('quests/claim', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/quests/claim-referral', async (req, res) => {
  const userId = authUid(req);
  const need = parseInt(req.body?.milestone ?? req.body?.need, 10);
  if (!userId || !need) return res.status(400).json({ error: 'bad request' });
  try {
    const m = REF_MILESTONES.find(x => x.need === need);
    if (!m) return res.status(400).json({ error: 'unknown milestone' });
    const refCount = (await db.get(`SELECT COUNT(*) as c FROM users WHERE referred_by = ?`, userId))?.c || 0;
    if (refCount < need) return res.status(400).json({ error: 'Не хватает рефералов' });
    const already = await db.get(`SELECT 1 FROM referral_rewards_claimed WHERE user_id = ? AND milestone = ?`, userId, need);
    if (already) return res.status(400).json({ error: 'Уже получено' });
    await db.run(`INSERT INTO referral_rewards_claimed (user_id, milestone) VALUES (?, ?)`, userId, need);
    const coinReward = m.coins || 0;
    let bal = 0;
    if (coinReward) bal = await addCoins(userId, coinReward, 'ref_milestone:' + need);
    else bal = (await db.get(`SELECT coins FROM users WHERE user_id = ?`, userId))?.coins || 0;
    // temp cosmetics stored in profile_settings meta for now
    let settings = await db.get(`SELECT * FROM profile_settings WHERE user_id = ?`, userId);
    let extra = {};
    try { extra = settings?.showcase ? {} : {}; } catch(_){}
    const buffs = [];
    if (settings?.bg_id) {/* keep */}
    const until = new Date(Date.now() + (m.days || 7) * 86400000).toISOString();
    if (m.reward_type === 'temp_prefix' || m.reward_type === 'temp_frame') {
      const row = await db.get(`SELECT showcase, bg_id, bg_color FROM profile_settings WHERE user_id = ?`, userId);
      let data = { buffs: [] };
      try {
        const raw = row?.showcase;
        if (raw) {
          const parsed = JSON.parse(raw);
          if (Array.isArray(parsed)) data.showcase = parsed;
          else data = parsed;
        }
      } catch(_){}
      if (!data.buffs) data.buffs = [];
      data.buffs.push({ type: m.reward_type, value: m.reward_value, until, title: m.title });
      await db.run(
        `INSERT INTO profile_settings (user_id, showcase, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(user_id) DO UPDATE SET showcase = excluded.showcase, updated_at = datetime('now')`,
        userId, JSON.stringify(data)
      );
    }
    if (!coinReward) bal = (await db.get(`SELECT coins FROM users WHERE user_id = ?`, userId))?.coins || 0;
    res.json({ ok: true, coins: bal, reward: m });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/miniapp/clan-cup', async (req, res) => {
  try {
    // сумма АК всех авторизованных по факультету + прирост за 7 дней из coin_transactions если есть
    const rows = await db.all(`
      SELECT faculty_id,
             COUNT(*) as members,
             COALESCE(SUM(coins),0) as total_coins
      FROM users
      WHERE dekant_authorized = 1 AND faculty_id IS NOT NULL AND faculty_id != ''
      GROUP BY faculty_id
      ORDER BY total_coins DESC
    `);
    let weekly = [];
    try {
      weekly = await db.all(`
        SELECT u.faculty_id, COALESCE(SUM(t.amount),0) as week_gain
        FROM coin_transactions t
        JOIN users u ON u.user_id = t.user_id
        WHERE t.amount > 0
          AND t.created_at >= datetime('now', '-7 days')
          AND u.faculty_id IS NOT NULL
        GROUP BY u.faculty_id
      `);
    } catch (_) {
      weekly = [];
    }
    const wmap = Object.fromEntries(weekly.map(w => [String(w.faculty_id), w.week_gain]));
    const list = rows.map((r, i) => {
      const clan = clanByFaculty(r.faculty_id) || { name: 'Клан', emoji: '🏳️', faculty: String(r.faculty_id) };
      return {
        place: i + 1,
        faculty_id: r.faculty_id,
        clan,
        members: r.members,
        total_coins: r.total_coins,
        week_gain: wmap[String(r.faculty_id)] || 0
      };
    }).sort((a, b) => (b.week_gain - a.week_gain) || (b.total_coins - a.total_coins))
      .map((r, i) => ({ ...r, place: i + 1 }));
    res.json({ week: weekKey(), list, leader: list[0] || null });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});


app.get('/api/miniapp/profile-bgs', async (req, res) => {
  const userId = parseInt(req.query.user_id, 10);
  try {
    // купленные фоны из инвентаря (shop category profile_bg)
    let owned = [];
    if (userId) {
      try {
        owned = await db.all(`
          SELECT s.id as item_id, s.name, s.metadata, s.image_url as item_image
          FROM user_inventory ui
          JOIN shop_items s ON s.id = ui.item_id
          WHERE ui.user_id = ? AND s.category = 'profile_bg'
        `, userId);
      } catch (e) { console.warn('owned bgs', e.message); }
    }
    const list = [{ id: 'none', name: 'Стандарт', css: '', image_url: null, owned: true }];
    for (const o of owned) {
      let meta = {};
      try { meta = typeof o.metadata === 'string' ? JSON.parse(o.metadata) : (o.metadata || {}); } catch (_) {}
      list.push({
        id: meta.bg_id || o.item_id,
        item_id: o.item_id,
        name: (o.name || '').replace(/^Фон:\s*/i, '') || meta.bg_id || o.item_id,
        css: meta.css || null,
        image_url: meta.image_url || o.item_image || null,
        owned: true
      });
    }
    res.json(list);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/profile-bgs', checkAdminPass, async (req, res) => {
  try { res.json(await db.all('SELECT * FROM profile_bgs ORDER BY sort_order, id')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/profile-bgs', checkAdminPass, async (req, res) => {
  const b = req.body || {};
  const id = String(b.id || '').trim() || ('bg_' + Date.now());
  try {
    await db.run(
      `INSERT INTO profile_bgs (id, name, css, image_url, is_active, sort_order)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, css=excluded.css, image_url=excluded.image_url,
         is_active=excluded.is_active, sort_order=excluded.sort_order`,
      id, b.name || id, b.css || null, b.image_url || null,
      b.is_active === false || b.is_active === 0 ? 0 : 1,
      parseInt(b.sort_order, 10) || 0
    );
    res.json({ success: true, id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/profile-bgs/:id', checkAdminPass, async (req, res) => {
  try {
    await db.run('DELETE FROM profile_bgs WHERE id = ?', req.params.id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


app.get('/api/miniapp/public-profile', async (req, res) => {
  const userId = parseInt(req.query.user_id, 10);
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  try {
    const user = await db.get(`SELECT user_id, full_name, name, nickname, group_name, faculty_id, coins, avatar_url,
      equipped_frame_id, equipped_prefix_id, equipped_nick_style_id, dekant_authorized
      FROM users WHERE user_id = ?`, userId);
    if (!user) return res.status(404).json({ error: 'not found' });
    const clan = clanByFaculty(user.faculty_id);
    let settings = await db.get(`SELECT * FROM profile_settings WHERE user_id = ?`, userId);
    let showcase = [];
    let bg = null;
    let bgCss = null;
    let bgImage = null;
    try {
      let list = [];
      try {
        const raw = settings?.showcase ? JSON.parse(settings.showcase) : [];
        list = Array.isArray(raw) ? raw : (Array.isArray(raw?.showcase) ? raw.showcase : []);
      } catch (_) { list = []; }
      // всегда пересобираем из owned + каталога (чистит старый мусор)
      showcase = await normalizeShowcaseForUser(userId, list);
      bg = settings?.bg_id || raw?.bg_id || null;
    } catch (_) {
      bg = settings?.bg_id || null;
    }
    if (!bg) bg = settings?.bg_id || null;

    async function resolveProfileBg(bgId) {
      if (!bgId || bgId === 'none') return { css: null, image: null };
      const base = String(bgId);
      const ids = [...new Set([
        base,
        base.replace(/^bg_/, ''),
        base.startsWith('bg_') ? base : ('bg_' + base)
      ])];
      const safeParse = (v) => {
        if (!v) return {};
        if (typeof v === 'object') return v;
        try { return JSON.parse(v); } catch { return {}; }
      };
      for (const id of ids) {
        try {
          const row = await db.get('SELECT css, image_url FROM profile_bgs WHERE id = ?', id);
          if (row && (row.css || row.image_url)) return { css: row.css || null, image: row.image_url || null };
        } catch (_) {}
      }
      for (const id of ids) {
        try {
          const item = await db.get('SELECT id, image_url, metadata FROM shop_items WHERE id = ?', id);
          if (!item) continue;
          const meta = safeParse(item.metadata);
          const image = item.image_url || meta.image_url || meta.url || null;
          const css = meta.css || null;
          if (image || css) return { css, image };
          if (meta.bg_id) {
            const row = await db.get('SELECT css, image_url FROM profile_bgs WHERE id = ?', meta.bg_id);
            if (row && (row.css || row.image_url)) return { css: row.css || null, image: row.image_url || null };
          }
        } catch (_) {}
      }
      // LIKE search for custom titles stored oddly
      try {
        const item = await db.get(
          `SELECT image_url, metadata FROM shop_items WHERE category = 'profile_bg' AND (id = ? OR id LIKE ?) LIMIT 1`,
          base, '%' + base + '%'
        );
        if (item) {
          const meta = safeParse(item.metadata);
          return {
            css: meta.css || null,
            image: item.image_url || meta.image_url || meta.url || null
          };
        }
      } catch (_) {}
      return { css: null, image: null };
    }

    if (bg && bg !== 'none') {
      const resolved = await resolveProfileBg(bg);
      bgCss = resolved.css;
      bgImage = resolved.image;
    }
    let achievements = [];
    try {
      achievements = await db.all(`
        SELECT a.*, COALESCE(ua.awarded_at, ua.earned_at) as awarded_at
        FROM user_achievements ua
        JOIN achievements a ON a.id = ua.achievement_id
        WHERE ua.user_id = ?
        ORDER BY COALESCE(ua.awarded_at, ua.earned_at) DESC LIMIT 50
      `, userId);
    } catch (e1) {
      try {
        achievements = await db.all(`
          SELECT a.*, ua.awarded_at
          FROM user_achievements ua
          JOIN achievements a ON a.id = ua.achievement_id
          WHERE ua.user_id = ?
          ORDER BY ua.awarded_at DESC LIMIT 50
        `, userId);
      } catch (e2) {
        try {
          achievements = await db.all(`
            SELECT a.*
            FROM user_achievements ua
            JOIN achievements a ON a.id = ua.achievement_id
            WHERE ua.user_id = ?
            LIMIT 50
          `, userId);
        } catch (e3) {
          console.warn('public-profile achievements', e3.message);
          achievements = [];
        }
      }
    }
    achievements = (achievements || []).map(a => ({
      ...a,
      icon: sanitizeIcon(a.icon),
      title: String(a.title || a.name || '').replace(/[<>]/g, '').slice(0, 120),
      name: String(a.name || a.title || '').replace(/[<>]/g, '').slice(0, 120),
      description: String(a.description || '').replace(/[<>]/g, '').slice(0, 300)
    }));

    // рамка для мини-профиля
    let frameOut = null;
    try {
      if (user.equipped_frame_id) {
        const fr = await db.get('SELECT id, name, metadata, image_url FROM shop_items WHERE id = ?', user.equipped_frame_id);
        if (fr) {
          let fm = {};
          try { fm = fr.metadata ? (typeof fr.metadata === 'string' ? JSON.parse(fr.metadata) : fr.metadata) : {}; } catch { fm = {}; }
          let img = fr.image_url || fm.image_url || fm.url || null;
          if (img && String(img).startsWith('data:image/') && String(img).length < 800000) {
            try {
              const saved = materializeDataUrl(String(img), 'frames');
              if (saved) {
                img = saved;
                await db.run('UPDATE shop_items SET image_url = ?, metadata = ? WHERE id = ?',
                  saved, JSON.stringify({ ...fm, image_url: saved, type: fm.type || 'overlay' }), fr.id).catch(() => {});
              }
            } catch (_) {}
          }
          if (img && String(img).startsWith('data:')) img = null;
          frameOut = {
            id: fr.id,
            name: fr.name,
            image_url: img,
            metadata: { ...fm, type: fm.type || (img ? 'overlay' : fm.type), image_url: img || fm.image_url }
          };
        }
      }
    } catch (e) { console.warn('public-profile frame', e.message); }

    let status = '';
    try { status = await readUserStatus(userId); } catch (_) {
      try { status = String(settings?.status || '').replace(/[<>]/g, '').slice(0, 40); } catch (_) {}
    }
    let levelInfo = { level: 1, title: 'Абитуриент' };
    try {
      const xp = await getUserXp(userId);
      const achCount = (achievements || []).length;
      levelInfo = { ...levelFromXp(xp), title: titleFromLevel(levelFromXp(xp).level, achCount) };
    } catch (_) {}

    res.json({
      user: {
        user_id: user.user_id,
        nickname: user.nickname || user.full_name || user.name,
        group_name: user.group_name,
        coins: user.coins,
        avatar_url: user.avatar_url,
        clan,
        equipped_frame_id: user.equipped_frame_id || null,
        status,
        level: levelInfo.level,
        title: levelInfo.title
      },
      status,
      level: levelInfo.level,
      title: levelInfo.title,
      frame: frameOut,
      showcase,
      bg,
      bg_css: bgCss,
      bg_image: bgImage,
      achievements: (achievements || []).map(a => ({
        id: a.id,
        title: a.title || a.name || a.id,
        name: a.title || a.name || a.id,
        icon: a.icon || '🏆',
        description: a.description || '',
        color: a.color || '#f5c542'
      }))
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});



/** Купить кастомный фон: имя + картинка, уникальный item на покупку */
app.post('/api/miniapp/buy-custom-bg', requireMiniappAuth, async (req, res) => {
  const userId = String(req.authUserId);
  const title = String(req.body?.name || req.body?.title || '').replace(/[<>]/g, '').trim().slice(0, 40);
  const rawImg = req.body?.dataUrl || req.body?.image || '';
  const dataUrl = sanitizeMediaUrl(rawImg, { allowDataImage: true, maxDataLen: 900000 });
  const priceOverride = null; // цена из товара
  if (!title) return res.status(400).json({ error: 'Укажи название фона' });
  if (!dataUrl || !String(dataUrl).startsWith('data:image/')) return res.status(400).json({ error: 'Нужна картинка (png/jpeg/gif/webp)' });
  try {
    const user = await db.get('SELECT * FROM users WHERE user_id = ?', userId);
    if (!user) return res.status(404).json({ error: 'Пользователь не найден' });

    const shopItem = await db.get(`SELECT * FROM shop_items WHERE id = 'bg_custom_make' AND is_active = 1`);
    const price = shopItem ? (shopItem.price || 0) : 300;
    if ((user.coins || 0) < price) return res.status(400).json({ error: 'Недостаточно АК' });

    const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i);
    if (!m) return res.status(400).json({ error: 'Формат: png, jpg, webp, gif' });
    const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 2.5 * 1024 * 1024) return res.status(400).json({ error: 'Максимум 2.5 МБ' });

    const dir = path.join(__dirname, 'public', 'uploads', 'custom');
    fs.mkdirSync(dir, { recursive: true });
    const fname = `u${userId}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${ext}`;
    fs.writeFileSync(path.join(dir, fname), buf);
    const url = '/uploads/custom/' + fname;

    // уникальный id на каждую покупку — имена могут совпадать у разных людей
    const itemId = `bg_u${userId}_${Date.now()}`;
    const bgId = itemId;
    const meta = JSON.stringify({ css: null, image_url: url, bg_id: bgId, personal: true, custom: true, title });

    await db.run('BEGIN IMMEDIATE TRANSACTION');
    try {
      await db.run('UPDATE users SET coins = coins - ? WHERE user_id = ?', price, userId);
      await db.run(
        `INSERT INTO shop_items (id, name, description, price, category, icon, max_per_user, is_consumable, is_active, metadata, image_url)
         VALUES (?, ?, ?, 0, 'profile_bg', '🖼️', 1, 0, 0, ?, ?)`,
        itemId, title, 'Личный кастомный фон', meta, url
      );
      await db.run('INSERT INTO user_inventory (user_id, item_id) VALUES (?, ?)', userId, itemId);
      await db.run('INSERT INTO user_purchases (user_id, item_id) VALUES (?, ?)', userId, itemId);
      await db.run('INSERT INTO coin_transactions (user_id, amount, reason) VALUES (?, ?, ?)', userId, -price, `Кастомный фон: ${title}`);
      await db.run(
        `INSERT INTO profile_settings (user_id, bg_id, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(user_id) DO UPDATE SET bg_id = excluded.bg_id, updated_at = datetime('now')`,
        userId, bgId
      );
      await db.run('COMMIT');
    } catch (e) {
      await db.run('ROLLBACK');
      throw e;
    }

    const newBal = (await db.get('SELECT coins FROM users WHERE user_id = ?', userId))?.coins;
    res.json({ success: true, url, item_id: itemId, bg_id: bgId, name: title, newBalance: newBal });
  } catch (e) {
    console.error('buy-custom-bg', e);
    res.status(500).json({ error: e.message || 'Ошибка' });
  }
});


app.post('/api/miniapp/profile-settings', requireMiniappAuth, async (req, res) => {
  const userId = String(req.authUserId);
  try {
    let bg_id = req.body?.bg_id ?? null;
    if (bg_id != null) bg_id = String(bg_id).slice(0, 64);
    let bg_color = req.body?.bg_color ?? null;
    if (bg_color != null) {
      bg_color = String(bg_color).slice(0, 32);
      if (!/^#?[0-9a-fA-F]{3,8}$|^rgba?\([^)]{1,40}\)$/.test(bg_color) && bg_color !== 'none') {
        bg_color = null;
      }
    }
    // фон только купленный или none
    if (bg_id && bg_id !== 'none') {
      const all = await db.all(`
        SELECT s.id, s.metadata FROM user_inventory ui
        JOIN shop_items s ON s.id = ui.item_id
        WHERE ui.user_id = ? AND s.category = 'profile_bg'
      `, userId);
      let ok = false;
      for (const row of all) {
        let m = {};
        try { m = row.metadata ? JSON.parse(row.metadata) : {}; } catch (_) {}
        if (row.id === bg_id || m.bg_id === bg_id || ('bg_' + bg_id) === row.id) { ok = true; break; }
      }
      if (!ok) return res.status(403).json({ error: 'Сначала купи этот фон в лавке' });
    }

    const showcase = await normalizeShowcaseForUser(userId, req.body?.showcase);
    const payload = JSON.stringify({ showcase, bg_id, bg_color });
    await db.run(
      `INSERT INTO profile_settings (user_id, showcase, bg_id, bg_color, updated_at)
       VALUES (?, ?, ?, ?, datetime('now'))
       ON CONFLICT(user_id) DO UPDATE SET
         showcase = excluded.showcase,
         bg_id = excluded.bg_id,
         bg_color = excluded.bg_color,
         updated_at = datetime('now')`,
      userId, payload, bg_id, bg_color
    );
    res.json({ ok: true, showcase });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});




// ===== Level / status / gift / poll =====


app.get('/api/miniapp/level', async (req, res) => {
  try {
    const userId = parseInt(req.query.user_id || req.miniappUserId || '0', 10);
    if (!userId) return res.status(400).json({ error: 'user_id' });
    const xp = await getUserXp(userId);
    const info = levelFromXp(xp);
    let achCount = 0;
    try {
      achCount = (await db.get(`SELECT COUNT(*) as c FROM user_achievements WHERE user_id = ?`, userId))?.c || 0;
    } catch (_) {}
    const title = titleFromLevel(info.level, achCount);
    const status = await readUserStatus(userId);
    res.json({ ...info, title, status, achCount });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/status', async (req, res) => {
  try {
    const userId = parseInt(
      req.body?.userId || req.body?.user_id || req.miniappUserId || req.authUserId || '0',
      10
    );
    if (!userId) return res.status(400).json({ error: 'user_id' });
    const status = await writeUserStatus(userId, req.body?.status || '');
    res.json({ ok: true, status });
  } catch (e) {
    console.error('status save', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/gift', async (req, res) => {
  try {
    const fromId = parseInt(req.body?.userId || req.body?.from_id || req.miniappUserId || '0', 10);
    const toId = parseInt(req.body?.toUserId || req.body?.to_id || '0', 10);
    const itemId = String(req.body?.itemId || req.body?.item_id || '');
    if (!fromId || !toId || !itemId) return res.status(400).json({ error: 'bad request' });
    if (fromId === toId) return res.status(400).json({ error: 'Нельзя подарить себе' });
    const inv = await db.get(
      `SELECT * FROM user_inventory WHERE user_id = ? AND item_id = ?`, fromId, itemId
    );
    if (!inv) return res.status(404).json({ error: 'Нет в сумке' });
    const item = await db.get(`SELECT * FROM shop_items WHERE id = ?`, itemId);
    if (!item) return res.status(404).json({ error: 'Предмет не найден' });
    // нельзя дарить если надето
    const me = await db.get(`SELECT equipped_frame_id, equipped_prefix_id, equipped_nick_style_id FROM users WHERE user_id = ?`, fromId);
    if (me && (me.equipped_frame_id === itemId || me.equipped_prefix_id === itemId || me.equipped_nick_style_id === itemId)) {
      return res.status(400).json({ error: 'Сначала сними предмет' });
    }
    const toUser = await db.get(`SELECT user_id FROM users WHERE user_id = ?`, toId);
    if (!toUser) return res.status(404).json({ error: 'Получатель не найден' });
    await db.run(`DELETE FROM user_inventory WHERE user_id = ? AND item_id = ?`, fromId, itemId);
    await db.run(
      `INSERT INTO user_inventory (user_id, item_id, purchased_at) VALUES (?, ?, datetime('now'))
       ON CONFLICT(user_id, item_id) DO NOTHING`,
      toId, itemId
    ).catch(async () => {
      await db.run(`INSERT OR IGNORE INTO user_inventory (user_id, item_id) VALUES (?, ?)`, toId, itemId);
    });
    try {
      await db.run(
        `INSERT INTO coin_transactions (user_id, amount, reason) VALUES (?, 0, ?)`,
        fromId, 'gift_sent:' + itemId + ':to:' + toId
      );
    } catch (_) {}
    res.json({ ok: true, itemId, toId });
  } catch (e) {
    console.error('gift', e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/miniapp/poll', async (req, res) => {
  try {
    const userId = parseInt(req.query.user_id || req.miniappUserId || '0', 10);
    const day = new Date().toISOString().slice(0, 10);
    let poll = await db.get(`SELECT * FROM polls WHERE active = 1 ORDER BY id DESC LIMIT 1`);
    if (!poll) {
      // seed today's default if none
      const opts = JSON.stringify(['Да', 'Нет', 'Сложно сказать']);
      await db.run(
        `INSERT INTO polls (question, options, active, day_key) VALUES (?, ?, 1, ?)`,
        'Как настроение перед сессией?', opts, day
      );
      poll = await db.get(`SELECT * FROM polls WHERE active = 1 ORDER BY id DESC LIMIT 1`);
    }
    let options = [];
    try { options = JSON.parse(poll.options); } catch { options = []; }
    let myVote = null;
    if (userId) {
      const v = await db.get(`SELECT option_idx FROM poll_votes WHERE poll_id = ? AND user_id = ?`, poll.id, userId);
      myVote = v != null ? v.option_idx : null;
    }
    const counts = await db.all(
      `SELECT option_idx, COUNT(*) as c FROM poll_votes WHERE poll_id = ? GROUP BY option_idx`,
      poll.id
    );
    const tally = options.map((_, i) => counts.find(c => c.option_idx === i)?.c || 0);
    const total = tally.reduce((a, b) => a + b, 0);
    res.json({
      id: poll.id,
      question: poll.question,
      options,
      myVote,
      tally,
      total
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/poll/vote', async (req, res) => {
  try {
    const userId = parseInt(req.body?.userId || req.body?.user_id || req.miniappUserId || '0', 10);
    const pollId = parseInt(req.body?.pollId || req.body?.poll_id, 10);
    const optionIdx = parseInt(req.body?.optionIdx ?? req.body?.option_idx, 10);
    if (!userId || !pollId || isNaN(optionIdx)) return res.status(400).json({ error: 'bad request' });
    const poll = await db.get(`SELECT * FROM polls WHERE id = ? AND active = 1`, pollId);
    if (!poll) return res.status(404).json({ error: 'Опрос не найден' });
    let options = [];
    try { options = JSON.parse(poll.options); } catch { options = []; }
    if (optionIdx < 0 || optionIdx >= options.length) return res.status(400).json({ error: 'bad option' });
    await db.run(
      `INSERT INTO poll_votes (poll_id, user_id, option_idx) VALUES (?, ?, ?)
       ON CONFLICT(poll_id, user_id) DO UPDATE SET option_idx = excluded.option_idx`,
      pollId, userId, optionIdx
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/miniapp/leaderboard-period', async (req, res) => {
  try {
    const period = String(req.query.period || 'week'); // week | month | growth24
    let sql;
    if (period === 'growth24') {
      sql = `
        SELECT u.user_id, u.full_name, u.name, u.nickname, u.group_name, u.avatar_url, u.faculty_id,
               COALESCE(SUM(ct.amount),0) as coins
        FROM coin_transactions ct
        JOIN users u ON u.user_id = ct.user_id
        WHERE ct.amount > 0
          AND datetime(ct.created_at) >= datetime('now', '-1 day')
          AND u.dekant_authorized = 1
        GROUP BY u.user_id
        HAVING coins > 0
        ORDER BY coins DESC
        LIMIT 50`;
    } else if (period === 'month') {
      sql = `
        SELECT u.user_id, u.full_name, u.name, u.nickname, u.group_name, u.avatar_url, u.faculty_id,
               COALESCE(SUM(ct.amount),0) as coins
        FROM coin_transactions ct
        JOIN users u ON u.user_id = ct.user_id
        WHERE ct.amount > 0
          AND datetime(ct.created_at) >= datetime('now', '-30 days')
          AND u.dekant_authorized = 1
        GROUP BY u.user_id
        ORDER BY coins DESC
        LIMIT 50`;
    } else {
      sql = `
        SELECT u.user_id, u.full_name, u.name, u.nickname, u.group_name, u.avatar_url, u.faculty_id,
               COALESCE(SUM(ct.amount),0) as coins
        FROM coin_transactions ct
        JOIN users u ON u.user_id = ct.user_id
        WHERE ct.amount > 0
          AND datetime(ct.created_at) >= datetime('now', '-7 days')
          AND u.dekant_authorized = 1
        GROUP BY u.user_id
        ORDER BY coins DESC
        LIMIT 50`;
    }
    const rows = await db.all(sql);
    res.json(rows.map(u => ({
      ...u,
      period,
      coins: u.coins || 0
    })));
  } catch (e) {
    console.error('lb-period', e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/miniapp/my-rank', async (req, res) => {
  try {
    const userId = parseInt(req.query.user_id || req.miniappUserId || '0', 10);
    if (!userId) return res.status(400).json({ error: 'user_id' });
    const me = await db.get(
      `SELECT user_id, coins, nickname, full_name, name, avatar_url, faculty_id
       FROM users WHERE user_id = ?`, userId
    );
    if (!me) return res.status(404).json({ error: 'not found' });
    const coins = me.coins || 0;
    const higher = (await db.get(
      `SELECT COUNT(*) as c FROM users
       WHERE dekant_authorized = 1 AND COALESCE(coins,0) > ?`, coins
    ))?.c || 0;
    const rank = higher + 1;
    // соседи: 2 выше, я, 2 ниже
    const above = await db.all(
      `SELECT user_id, nickname, full_name, name, coins, avatar_url
       FROM users WHERE dekant_authorized = 1 AND COALESCE(coins,0) > ?
       ORDER BY coins ASC LIMIT 2`, coins
    );
    const below = await db.all(
      `SELECT user_id, nickname, full_name, name, coins, avatar_url
       FROM users WHERE dekant_authorized = 1 AND COALESCE(coins,0) < ?
       ORDER BY coins DESC LIMIT 2`, coins
    );
    const same = await db.all(
      `SELECT user_id, nickname, full_name, name, coins, avatar_url
       FROM users WHERE dekant_authorized = 1 AND COALESCE(coins,0) = ? AND user_id != ?
       ORDER BY user_id LIMIT 2`, coins, userId
    );
    // цель: топ-40
    const targetRank = 40;
    let gap = 0;
    if (rank > targetRank) {
      const at40 = await db.get(
        `SELECT coins FROM users WHERE dekant_authorized = 1
         ORDER BY coins DESC LIMIT 1 OFFSET 39`
      );
      gap = Math.max(0, ((at40?.coins || 0) - coins) + 1);
    }
    res.json({
      rank,
      coins,
      targetRank,
      gapToTarget: gap,
      above: above.reverse(),
      below,
      same
    });
  } catch (e) {
    console.error('my-rank', e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/miniapp/leaderboard', async (req, res) => {
  try {
    let top;
    try {
      top = await db.all(`SELECT user_id, full_name, name, group_name, coins, avatar_url, nickname, faculty_id, equipped_frame_id, equipped_prefix_id, equipped_nick_style_id FROM users WHERE dekant_authorized = 1 ORDER BY coins DESC LIMIT 50`);
    } catch {
      top = await db.all(`SELECT user_id, full_name, name, group_name, coins, avatar_url, nickname, faculty_id, equipped_frame_id, equipped_prefix_id FROM users WHERE dekant_authorized = 1 ORDER BY coins DESC LIMIT 50`);
    }
    const enriched = [];
    const safeParse = (v) => {
      if (!v) return {};
      if (typeof v === 'object') return v;
      try { return JSON.parse(v); } catch { return {}; }
    };
    for (const u of top) {
      let frame = null, prefix = null, nickStyleItem = null;
      if (u.equipped_frame_id) frame = await db.get('SELECT id, name, metadata, image_url FROM shop_items WHERE id = ?', u.equipped_frame_id);
      if (u.equipped_prefix_id) prefix = await db.get('SELECT id, name, metadata FROM shop_items WHERE id = ?', u.equipped_prefix_id);
      if (u.equipped_nick_style_id) nickStyleItem = await db.get('SELECT id, name, metadata FROM shop_items WHERE id = ?', u.equipped_nick_style_id);
      const nsMeta = nickStyleItem ? safeParse(nickStyleItem.metadata) : {};
      let frameOut = null;
      if (frame) {
        const fm = safeParse(frame.metadata);
        let img = frame.image_url || fm.image_url || fm.url || null;
        // base64 → файл только если ещё не /uploads (иначе топ тормозит)
        if (img && String(img).startsWith('data:image/')) {
          // не конвертим гигантов > 800KB в запросе топа
          const approx = Math.floor(String(img).length * 0.75);
          if (approx > 800 * 1024) {
            img = null;
          } else {
            try {
              const saved = materializeDataUrl(String(img), 'frames');
              if (saved) {
                img = saved;
                const newMeta = { ...fm, image_url: saved, type: fm.type || 'overlay' };
                await db.run(
                  `UPDATE shop_items SET image_url = ?, metadata = ? WHERE id = ?`,
                  saved, JSON.stringify(newMeta), frame.id
                ).catch(() => {});
              }
            } catch (e) {
              console.warn('[lb] frame materialize', frame.id, e.message);
              img = null;
            }
          }
        }
        if (img && String(img).startsWith('data:')) img = null;
        frameOut = {
          id: frame.id,
          name: frame.name,
          image_url: img,
          metadata: { ...fm, type: fm.type || (img ? 'overlay' : fm.type), image_url: img || fm.image_url }
        };
      }
      enriched.push({
        ...u,
        nickname: u.nickname || u.full_name || u.name || `Студент ${u.user_id}`,
        frame: frameOut,
        prefix: prefix ? { ...prefix, metadata: safeParse(prefix.metadata) } : null,
        nick_style: (nsMeta.gradient ? nsMeta : (nsMeta.style || nsMeta.nick_style || (['gradient','gold','fire','ocean','neon'].includes(String(nsMeta.name||'').toLowerCase()) ? String(nsMeta.name).toLowerCase() : null) || null)),
        nick_style_meta: nsMeta,
        faculty_id: u.faculty_id ?? null,
        clan: (typeof clanByFaculty === 'function' ? clanByFaculty(u.faculty_id) : null)
      });
    }
    res.json(enriched);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Ошибка сервера' }); }
});

// ===== РЕФЕРАЛЬНАЯ СИСТЕМА =====

// Одно открытие миниаппы = один event (вызывается клиентом один раз при старте)
app.post('/api/miniapp/track-open', async (req, res) => {
  const userId = parseInt(req.body?.userId ?? req.body?.user_id ?? req.query?.user_id, 10);
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  try {
    const counted = await trackMiniappOpenCooldown(userId);
    await trackPresence(userId);
    try { await db.run(`UPDATE users SET last_seen = datetime('now') WHERE user_id = ?`, userId); } catch (_) {}
    res.json({ ok: true, counted: !!counted });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/apply-referral', async (req, res) => {
  const uid = parseInt(req.body?.userId ?? req.body?.user_id, 10);
  const refCode = req.body?.refCode ?? req.body?.ref_code;
  if (!uid || !refCode) return res.status(400).json({ error: 'Неверные данные' });

  try {
    try { await db.exec(`ALTER TABLE users ADD COLUMN referred_by INTEGER`); } catch (_) {}
    try { await db.exec(`ALTER TABLE users ADD COLUMN ref_code TEXT`); } catch (_) {}

    const user = await db.get('SELECT user_id, referred_by FROM users WHERE user_id = ?', uid);
    if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
    if (user.referred_by != null && String(user.referred_by) !== '' && Number(user.referred_by) !== 0) {
      return res.status(400).json({ error: 'Вы уже использовали код дружбы', already_used: true });
    }

    let raw = String(refCode).trim().toUpperCase();
    raw = raw.replace(/^START=/i, '').replace(/^REF_/i, '');

    let inviterId = null;
    if (/^AK[A-Z0-9]+$/.test(raw)) {
      const byCode = await db.get(
        "SELECT user_id FROM users WHERE UPPER(COALESCE(ref_code, '')) = ?",
        raw
      );
      if (byCode) inviterId = parseInt(byCode.user_id, 10);
      if (!inviterId) {
        const core = raw.slice(2).replace(/[^A-Z0-9]/g, '');
        const maybeId = parseInt(core, 36);
        if (!isNaN(maybeId) && maybeId > 0) {
          const byId = await db.get('SELECT user_id FROM users WHERE user_id = ?', maybeId);
          if (byId) inviterId = parseInt(byId.user_id, 10);
        }
      }
    }
    if (!inviterId && /^\d+$/.test(String(refCode).trim())) {
      const n = parseInt(String(refCode).trim(), 10);
      const byId = await db.get('SELECT user_id FROM users WHERE user_id = ?', n);
      if (byId) inviterId = parseInt(byId.user_id, 10);
    }

    if (!inviterId) return res.status(400).json({ error: 'Код дружбы не найден' });
    if (inviterId === uid) return res.status(400).json({ error: 'Нельзя ввести свой код' });

    const inviterFull = await db.get('SELECT user_id, referred_by FROM users WHERE user_id = ?', inviterId);
    if (!inviterFull) return res.status(400).json({ error: 'Код дружбы не найден' });
    if (inviterFull.referred_by != null && parseInt(inviterFull.referred_by, 10) === uid) {
      return res.status(400).json({ error: 'Нельзя ввести код своего реферала' });
    }

    // Пишем строго INTEGER
    const r1 = await db.run(
      'UPDATE users SET referred_by = ?, coins = COALESCE(coins, 0) + 50 WHERE user_id = ? AND (referred_by IS NULL OR referred_by = 0)',
      inviterId, uid
    );
    // sqlite package: changes field
    // перечитаем — главное, чтобы referred_by записался
    const after = await db.get('SELECT referred_by FROM users WHERE user_id = ?', uid);
    if (after?.referred_by == null || Number(after.referred_by) === 0) {
      // fallback без условия referred_by
      await db.run('UPDATE users SET referred_by = ?, coins = COALESCE(coins, 0) + 50 WHERE user_id = ?', inviterId, uid);
    }
    const after2 = await db.get('SELECT referred_by FROM users WHERE user_id = ?', uid);
    if (after2?.referred_by == null) {
      return res.status(500).json({ error: 'Не удалось сохранить реферала' });
    }
    // если уже был другой — не двойной бонус
    if (Number(after2.referred_by) !== Number(inviterId) && Number(after?.referred_by) === Number(after2.referred_by) && after?.referred_by) {
      return res.status(400).json({ error: 'Вы уже использовали код дружбы', already_used: true });
    }

    await db.run('UPDATE users SET coins = COALESCE(coins, 0) + 100 WHERE user_id = ?', inviterId);
    try {
      await db.run('INSERT INTO coin_transactions (user_id, amount, reason) VALUES (?, 50, ?)', uid, 'Бонус за код дружбы');
      await db.run('INSERT INTO coin_transactions (user_id, amount, reason) VALUES (?, 100, ?)', inviterId, 'Бонус за приглашение друга');
    } catch (_) {}

    trackEvent(uid, 'referral_applied', { inviter: inviterId });
    trackEvent(inviterId, 'referral_invite_success', { invited: uid });

    // проверим запись
    const check = await db.get('SELECT referred_by FROM users WHERE user_id = ?', uid);
    console.log('[REF] apply ok', { uid, inviterId, referred_by: check?.referred_by });

    res.json({
      success: true,
      bonus: 50,
      inviterBonus: 100,
      already_used: true,
      referred_by: check?.referred_by ?? inviterId
    });
  } catch (e) {
    console.error('apply-referral', e);
    res.status(500).json({ error: e.message || 'Ошибка сервера' });
  }
});

app.get('/api/miniapp/referral-info', async (req, res) => {
  const userId = parseInt(req.query.user_id, 10);
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  try {
    try { await db.exec(`ALTER TABLE users ADD COLUMN referred_by INTEGER`); } catch (_) {}
    try { await db.exec(`ALTER TABLE users ADD COLUMN ref_code TEXT`); } catch (_) {}

    const code = await ensureRefCode(userId);
    // сравнение и как число, и как текст — на случай старых записей
    const countRow = await db.get(
      `SELECT COUNT(*) as c FROM users
       WHERE referred_by = ?
          OR CAST(referred_by AS INTEGER) = ?
          OR CAST(referred_by AS TEXT) = ?`,
      userId, userId, String(userId)
    );
    const count = countRow?.c || 0;
    console.log('[REF] referral-info count', userId, count);
    const refLink = buildRefLink(code);
    const friends = await db.all(
      `SELECT user_id, COALESCE(nickname, full_name, name) as name, group_name, last_seen
       FROM users
       WHERE referred_by = ? OR CAST(referred_by AS TEXT) = ?
       ORDER BY last_seen DESC LIMIT 30`,
      userId, String(userId)
    );
    const me = await db.get('SELECT referred_by FROM users WHERE user_id = ?', userId);
    let already = me?.referred_by != null && String(me.referred_by) !== '' && Number(me.referred_by) !== 0;
    // fallback: бонус уже начисляли
    if (!already) {
      try {
        const tx = await db.get(
          `SELECT id FROM coin_transactions WHERE user_id = ? AND (reason LIKE '%код дружбы%' OR reason LIKE '%реф%') LIMIT 1`,
          userId
        );
        if (tx) already = true;
      } catch (_) {}
    }
    res.json({
      ref_code: code,
      ref_link: refLink,
      ref_count: count,
      friends: friends || [],
      already_used: !!already,
      referred_by: me?.referred_by ?? null,
      rewards: { invitee: 50, inviter: 100 }
    });
  } catch (e) {
    console.error('referral-info', e);
    res.status(500).json({ error: e.message });
  }
});


app.get('/api/miniapp/leaderboard-clans', async (req, res) => {
  try {
    const rows = await db.all(`
      SELECT faculty_id,
             COUNT(*) as members,
             COALESCE(SUM(coins), 0) as total_coins,
             COALESCE(AVG(coins), 0) as avg_coins
      FROM users
      WHERE dekant_authorized = 1 AND faculty_id IS NOT NULL AND faculty_id != ''
      GROUP BY faculty_id
      ORDER BY total_coins DESC
    `);
    const list = rows.map((r, i) => {
      const clan = clanByFaculty(r.faculty_id) || {
        id: 'unknown', name: 'Без клана', tag: '—', emoji: '❓', faculty: String(r.faculty_id)
      };
      return {
        place: i + 1,
        faculty_id: r.faculty_id,
        clan,
        members: r.members || 0,
        total_coins: r.total_coins || 0,
        avg_coins: Math.round(r.avg_coins || 0)
      };
    });
    res.json(list);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

app.get('/api/miniapp/leaderboard-referrals', async (req, res) => {
  try {
    const top = await db.all(`
      SELECT
        u.user_id, u.full_name, u.name, u.group_name, u.coins, u.avatar_url, u.nickname, u.faculty_id,
        u.equipped_frame_id, u.equipped_prefix_id, u.equipped_nick_style_id,
        COUNT(r.user_id) AS referral_count
      FROM users u
      LEFT JOIN users r ON r.referred_by = u.user_id
      WHERE u.dekant_authorized = 1
      GROUP BY u.user_id
      HAVING referral_count > 0
      ORDER BY referral_count DESC, u.coins DESC
      LIMIT 50
    `);
    const enriched = [];
    const safeParse = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return {}; } };
    for (const u of top) {
      let frame = null, prefix = null, nickStyleItem = null;
      if (u.equipped_frame_id) frame = await db.get('SELECT id, name, metadata, image_url FROM shop_items WHERE id = ?', u.equipped_frame_id);
      if (u.equipped_prefix_id) prefix = await db.get('SELECT id, name, metadata FROM shop_items WHERE id = ?', u.equipped_prefix_id);
      if (u.equipped_nick_style_id) nickStyleItem = await db.get('SELECT id, name, metadata FROM shop_items WHERE id = ?', u.equipped_nick_style_id);
      const nsMeta = nickStyleItem ? safeParse(nickStyleItem.metadata) : {};
      let frameOut = null;
      if (frame) {
        const fm = safeParse(frame.metadata);
        let img = frame.image_url || fm.image_url || fm.url || null;
        if (img && String(img).startsWith('data:image/')) {
          try {
            const approx = Math.floor(String(img).length * 0.75);
            if (approx <= 800 * 1024) {
              const saved = materializeDataUrl(String(img), 'frames');
              if (saved) {
                img = saved;
                await db.run(`UPDATE shop_items SET image_url = ?, metadata = ? WHERE id = ?`,
                  saved, JSON.stringify({ ...fm, image_url: saved, type: fm.type || 'overlay' }), frame.id).catch(() => {});
              }
            } else img = null;
          } catch (_) { img = null; }
        }
        if (img && String(img).startsWith('data:')) img = null;
        frameOut = { id: frame.id, name: frame.name, image_url: img, metadata: { ...fm, type: fm.type || (img ? 'overlay' : fm.type), image_url: img || fm.image_url } };
      }
      enriched.push({
        ...u,
        nickname: u.nickname || u.full_name || u.name || `Студент ${u.user_id}`,
        referral_count: u.referral_count || 0,
        frame: frameOut,
        prefix: prefix ? { ...prefix, metadata: safeParse(prefix.metadata) } : null,
        nick_style: (nsMeta.gradient ? nsMeta : (nsMeta.style || nsMeta.nick_style || (['gradient','gold','fire','ocean','neon'].includes(String(nsMeta.name||'').toLowerCase()) ? String(nsMeta.name).toLowerCase() : null) || null)),
        nick_style_meta: nsMeta,
        faculty_id: u.faculty_id ?? null,
        clan: (typeof clanByFaculty === 'function' ? clanByFaculty(u.faculty_id) : null)
      });
    }
    res.json(enriched);
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: 'Ошибка сервера' });
  }
});

// ===== КОЛЕСО ФОРТУНЫ =====
app.get('/api/miniapp/wheel', async (req, res) => {
  const userId = parseInt(req.query.user_id, 10);
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  try {
    try { await db.exec(`ALTER TABLE users ADD COLUMN extra_spins INTEGER DEFAULT 0`); } catch (_) {}
    const prizes = await db.all(`SELECT * FROM wheel_prizes WHERE is_active = 1 ORDER BY sort_order, chance DESC`);
    const todaySpin = await db.get(
      `SELECT id, spun_at FROM wheel_spins WHERE user_id = ? AND date(spun_at) = date('now') AND COALESCE(used_extra, 0) = 0 ORDER BY id DESC LIMIT 1`,
      userId
    );
    // free daily used?
    const freeUsed = !!todaySpin;
    const u = await db.get('SELECT extra_spins, coins FROM users WHERE user_id = ?', userId);
    const extra = Number(u?.extra_spins || 0);
    const canSpin = !freeUsed || extra > 0;
    let nextAt = null;
    if (freeUsed && extra <= 0) {
      // next midnight UTC-ish server local
      const d = new Date();
      d.setHours(24, 0, 0, 0);
      nextAt = d.toISOString();
    }
    res.json({
      prizes,
      canSpin,
      freeUsed,
      extraSpins: extra,
      nextAt,
      coins: u?.coins ?? 0
    });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/wheel/spin', async (req, res) => {
  const userId = authUid(req);
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  try {
    try { await db.exec(`ALTER TABLE users ADD COLUMN extra_spins INTEGER DEFAULT 0`); } catch (_) {}
    try { await db.exec(`ALTER TABLE wheel_spins ADD COLUMN used_extra INTEGER DEFAULT 0`); } catch (_) {}

    const u = await db.get('SELECT extra_spins, coins FROM users WHERE user_id = ?', userId);
    if (!u) return res.status(404).json({ error: 'user not found' });

    const freeToday = await db.get(
      `SELECT id FROM wheel_spins WHERE user_id = ? AND date(spun_at) = date('now') AND COALESCE(used_extra, 0) = 0 LIMIT 1`,
      userId
    );
    const extra = Number(u.extra_spins || 0);
    let useExtra = false;
    if (freeToday) {
      if (extra <= 0) return res.status(400).json({ error: 'Крутка уже использована. Доп. спинов нет.' });
      useExtra = true;
    }

    const prizes = await db.all(`SELECT * FROM wheel_prizes WHERE is_active = 1`);
    if (!prizes.length) return res.status(400).json({ error: 'Нет призов' });

    const totalChance = prizes.reduce((s, p) => s + (Number(p.chance) || 0), 0) || 1;
    let r = Math.random() * totalChance;
    let won = prizes[prizes.length - 1];
    for (const p of prizes) {
      r -= Number(p.chance) || 0;
      if (r <= 0) { won = p; break; }
    }

    await db.run('BEGIN');
    if (useExtra) {
      await db.run('UPDATE users SET extra_spins = CASE WHEN COALESCE(extra_spins,0) > 0 THEN extra_spins - 1 ELSE 0 END WHERE user_id = ?', userId);
    }
    // apply prize
    let grantedMeta = null;
    if (won.prize_type === 'coins') {
      const amt = parseInt(won.prize_value, 10) || 0;
      if (amt) await addCoins(userId, amt, 'wheel:' + (won.id || 'spin'));
    } else if (won.prize_type === 'item' || won.prize_type === 'shop_item') {
      // prize_value: itemId  или  itemId|days
      const parts = String(won.prize_value || '').split('|');
      const itemId = parts[0];
      const days = parseInt(parts[1], 10) || 0;
      grantedMeta = await grantItemReward(userId, itemId, { days, source: 'wheel:' + won.id, autoEquip: true });
    } else if (won.prize_type === 'temp_item' || won.prize_type === 'temp_frame' || won.prize_type === 'temp_prefix' || won.prize_type === 'temp_nick') {
      // prize_value: itemId|days  (days по умолчанию 3)
      const parts = String(won.prize_value || '').split('|');
      const itemId = parts[0];
      const days = parseInt(parts[1], 10) || 3;
      grantedMeta = await grantItemReward(userId, itemId, { days, source: 'wheel:' + won.id, autoEquip: true });
    } else if (won.prize_type === 'extra_spin') {
      const n = parseInt(won.prize_value, 10) || 1;
      await db.run('UPDATE users SET extra_spins = COALESCE(extra_spins,0) + ? WHERE user_id = ?', n, userId);
    }
    await db.run(
      `INSERT INTO wheel_spins (user_id, prize_id, prize_name, prize_type, prize_value, used_extra) VALUES (?, ?, ?, ?, ?, ?)`,
      userId, won.id, won.name, won.prize_type, won.prize_value, useExtra ? 1 : 0
    );
    await db.run('COMMIT');

    const user = await db.get('SELECT coins, extra_spins FROM users WHERE user_id = ?', userId);
    
    try {
      const day = new Date().toISOString().slice(0, 10);
      await db.run(`INSERT INTO daily_progress (user_id, day, quest_id, done) VALUES (?, ?, 'spin_wheel', 1)
        ON CONFLICT(user_id, day, quest_id) DO UPDATE SET done = 1`, userId, day);
    } catch (_) {}
res.json({
      success: true,
      prize: { id: won.id, name: won.name, prize_type: won.prize_type, prize_value: won.prize_value, icon: won.icon, color: won.color },
      coins: user?.coins ?? null,
      extraSpins: Number(user?.extra_spins || 0),
      usedExtra: useExtra
    });
  } catch (e) {
    try { await db.run('ROLLBACK'); } catch (_) {}
    console.error(e);
    res.status(500).json({ error: e.message || 'Ошибка сервера' });
  }
});

// Админ: выдать / снять доп. спины (amount может быть отрицательным)
app.post('/api/admin/grant-spins', checkAdminPass, async (req, res) => {
  try {
    const userId = String(req.body?.userId ?? req.body?.user_id ?? '').trim();
    let amount = Number(req.body?.amount);
    if (!userId) return res.status(400).json({ error: 'Укажи userId' });
    if (!Number.isFinite(amount) || Math.trunc(amount) === 0) {
      return res.status(400).json({ error: 'Сумма должна быть числом ≠ 0 (например 3 или -2)' });
    }
    amount = Math.trunc(amount);
    try { await db.exec(`ALTER TABLE users ADD COLUMN extra_spins INTEGER DEFAULT 0`); } catch (_) {}

    const exists = await db.get('SELECT user_id, extra_spins FROM users WHERE user_id = ?', userId);
    if (!exists) return res.status(404).json({ error: 'Пользователь не найден' });

    // setAbsolute: true — поставить ровно N спинов
    if (req.body?.setAbsolute === true || req.body?.set === true) {
      const val = Math.max(0, amount);
      await db.run('UPDATE users SET extra_spins = ? WHERE user_id = ?', val, userId);
    } else {
      await db.run(
        `UPDATE users SET extra_spins = MAX(0, COALESCE(extra_spins,0) + ?) WHERE user_id = ?`,
        amount, userId
      );
    }
    const u = await db.get(
      `SELECT user_id, extra_spins, COALESCE(nickname, full_name, name) as name FROM users WHERE user_id = ?`,
      userId
    );
    res.json({ success: true, user: u, delta: amount });
  } catch (e) {
    console.error('grant-spins', e);
    res.status(500).json({ error: e.message });
  }
});

// ===== АДМИНКА КОЛЕСА =====

app.get('/api/admin/wheel', checkAdminPass, async (req, res) => {
  const items = await db.all('SELECT * FROM wheel_prizes ORDER BY sort_order, chance DESC');
  res.json(items);
});

app.post('/api/admin/wheel', checkAdminPass, async (req, res) => {
  const { id, name, prize_type, prize_value, chance, icon, color, is_active, sort_order } = req.body;
  if (!id || !name || !prize_type || prize_value === undefined) {
    return res.status(400).json({ error: 'id, name, prize_type, prize_value обязательны' });
  }
  try {
    const existing = await db.get('SELECT id FROM wheel_prizes WHERE id = ?', id);
    if (existing) {
      await db.run(
        `UPDATE wheel_prizes SET name=?, prize_type=?, prize_value=?, chance=?, icon=?, color=?, is_active=?, sort_order=? WHERE id=?`,
        name, prize_type, String(prize_value), Number(chance) || 1, icon || '🎁', color || '#2dd4a8',
        (is_active === 0 || is_active === false) ? 0 : 1, sort_order || 0, id
      );
    } else {
      await db.run(
        `INSERT INTO wheel_prizes (id, name, prize_type, prize_value, chance, icon, color, is_active, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id, name, prize_type, String(prize_value), Number(chance) || 1, icon || '🎁', color || '#2dd4a8',
        (is_active === 0 || is_active === false) ? 0 : 1, sort_order || 0
      );
    }
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/admin/wheel/:id', checkAdminPass, async (req, res) => {
  await db.run('DELETE FROM wheel_prizes WHERE id = ?', req.params.id);
  res.json({ success: true });
});



// ===== Админка: задания =====
app.get('/api/admin/quests', checkAdminPass, async (req, res) => {
  try {
    const rows = await db.all('SELECT * FROM quest_defs ORDER BY sort_order, id');
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/quests', checkAdminPass, async (req, res) => {
  const b = req.body || {};
  const id = String(b.id || '').trim() || ('quest_' + Date.now());
  try {
    await db.run(
      `INSERT INTO quest_defs (id, title, description, reward, quest_type, trigger_key, auto_complete, is_active, sort_order, icon, reward_item_id, reward_days)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         title=excluded.title, description=excluded.description, reward=excluded.reward,
         quest_type=excluded.quest_type, trigger_key=excluded.trigger_key,
         auto_complete=excluded.auto_complete, is_active=excluded.is_active,
         sort_order=excluded.sort_order, icon=excluded.icon,
         reward_item_id=excluded.reward_item_id, reward_days=excluded.reward_days`,
      id,
      b.title || 'Задание',
      b.description || '',
      parseInt(b.reward, 10) || 10,
      b.quest_type || 'daily',
      b.trigger_key || id,
      b.auto_complete ? 1 : 0,
      b.is_active === false || b.is_active === 0 ? 0 : 1,
      parseInt(b.sort_order, 10) || 0,
      b.icon || '📋',
      b.reward_item_id || null,
      parseInt(b.reward_days, 10) || 0
    );
    res.json({ success: true, id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/quests/:id', checkAdminPass, async (req, res) => {
  try {
    await db.run('DELETE FROM quest_defs WHERE id = ?', req.params.id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


/** data:image/... → /uploads/frames/... (для рамок/иконок без base64 в БД) */
function materializeDataUrl(dataUrl, subdir = 'frames') {
  if (!dataUrl || typeof dataUrl !== 'string') return null;
  if (!dataUrl.startsWith('data:image/')) return dataUrl; // already path/url
  const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i);
  if (!m) return null;
  const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 2.5 * 1024 * 1024) throw new Error('Файл больше 2.5 МБ');
  const dir = path.join(__dirname, 'public', 'uploads', subdir);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${subdir.slice(0, 3)}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
  fs.writeFileSync(path.join(dir, name), buf);
  return '/uploads/' + subdir + '/' + name;
}


/** Загрузка иконки (dataURL base64) -> public/uploads */
app.post('/api/admin/upload-icon', checkAdminPass, async (req, res) => {
  try {
    const dataUrl = req.body?.dataUrl || req.body?.image || '';
    const subdir = String(req.body?.subdir || 'icons').replace(/[^a-z0-9_-]/gi, '') || 'icons';
    if (!dataUrl.startsWith('data:image/')) return res.status(400).json({ error: 'Нужен data:image/...' });
    const url = materializeDataUrl(dataUrl, subdir);
    if (!url) return res.status(400).json({ error: 'Неверный формат' });
    res.json({ success: true, url });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});



// ===== Админ: просмотр/правка SQLite =====
const DB_ADMIN_TABLES_WHITELIST = null; // null = все таблицы

app.get('/api/admin/db/tables', checkAdminDbPass, async (req, res) => {
  try {
    const rows = await db.all(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
    res.json(rows.map(r => r.name));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/db/table/:name', checkAdminDbPass, async (req, res) => {
  const name = String(req.params.name || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!name) return res.status(400).json({ error: 'bad table' });
  const limit = Math.min(parseInt(req.query.limit, 10) || 100, 500);
  const offset = parseInt(req.query.offset, 10) || 0;
  const q = String(req.query.q || '').trim();
  try {
    const cols = await db.all(`PRAGMA table_info(${name})`);
    let sql = `SELECT * FROM ${name}`;
    const params = [];
    if (q) {
      // простой поиск по текстовым колонкам
      const textCols = cols.filter(c => /TEXT|CHAR|CLOB/i.test(c.type) || !c.type).map(c => c.name);
      if (textCols.length) {
        sql += ' WHERE ' + textCols.map(c => `CAST(${c} AS TEXT) LIKE ?`).join(' OR ');
        textCols.forEach(() => params.push('%' + q + '%'));
      }
    }
    const countRow = await db.get(`SELECT COUNT(*) as c FROM (${sql})`, ...params);
    sql += ` LIMIT ? OFFSET ?`;
    params.push(limit, offset);
    const rows = await db.all(sql, ...params);
    res.json({ columns: cols, rows, total: countRow?.c || 0, limit, offset });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/db/update', checkAdminDbPass, async (req, res) => {
  const { table, pk, pkValue, values } = req.body || {};
  const t = String(table || '').replace(/[^a-zA-Z0-9_]/g, '');
  const p = String(pk || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!t || !p || pkValue === undefined || !values || typeof values !== 'object') {
    return res.status(400).json({ error: 'table, pk, pkValue, values required' });
  }
  try {
    const cols = await db.all(`PRAGMA table_info(${t})`);
    const allowed = new Set(cols.map(c => c.name));
    const sets = [];
    const params = [];
    for (const [k, v] of Object.entries(values)) {
      if (!allowed.has(k) || k === p) continue;
      sets.push(`${k} = ?`);
      params.push(v);
    }
    if (!sets.length) return res.status(400).json({ error: 'nothing to update' });
    params.push(pkValue);
    await db.run(`UPDATE ${t} SET ${sets.join(', ')} WHERE ${p} = ?`, ...params);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/db/insert', checkAdminDbPass, async (req, res) => {
  const { table, values } = req.body || {};
  const t = String(table || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!t || !values || typeof values !== 'object') return res.status(400).json({ error: 'table, values required' });
  try {
    const cols = await db.all(`PRAGMA table_info(${t})`);
    const allowed = new Set(cols.map(c => c.name));
    const keys = Object.keys(values).filter(k => allowed.has(k));
    if (!keys.length) return res.status(400).json({ error: 'no valid columns' });
    const placeholders = keys.map(() => '?').join(',');
    await db.run(
      `INSERT INTO ${t} (${keys.join(',')}) VALUES (${placeholders})`,
      ...keys.map(k => values[k])
    );
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/db/delete', checkAdminDbPass, async (req, res) => {
  const { table, pk, pkValue } = req.body || {};
  const t = String(table || '').replace(/[^a-zA-Z0-9_]/g, '');
  const p = String(pk || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!t || !p || pkValue === undefined) return res.status(400).json({ error: 'table, pk, pkValue required' });
  try {
    await db.run(`DELETE FROM ${t} WHERE ${p} = ?`, pkValue);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/db/query', checkAdminDbPass, async (req, res) => {
  const sql = String(req.body?.sql || '').trim();
  if (!sql) return res.status(400).json({ error: 'sql required' });
  const lower = sql.toLowerCase();
  // только SELECT / PRAGMA / WITH — без DDL/DML через свободный SQL
  if (!/^\s*(select|pragma|with)\b/i.test(sql)) {
    return res.status(400).json({ error: 'Разрешены только SELECT / PRAGMA / WITH. Для правок используй форму строки.' });
  }
  if (/\b(insert|update|delete|drop|alter|attach|detach|replace|create|truncate)\b/i.test(lower.replace(/^\s*select[\s\S]*?\bfrom\b/i, ''))) {
    // soft check - still block dangerous
  }
  try {
    const rows = await db.all(sql);
    res.json({ rows: rows || [], columns: rows?.[0] ? Object.keys(rows[0]) : [] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ==========================================
// ===== АДМИНКА ДОСТИЖЕНИЙ =====
// ==========================================
app.get('/api/admin/achievements', checkAdminPass, async (req, res) => {
  try {
    const achs = await db.all('SELECT * FROM achievements ORDER BY id');
    res.json(achs);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/achievements', checkAdminPass, async (req, res) => {
  const b = req.body || {};
  const id = String(b.id || '').trim() || ('ach_' + Date.now());
  const name = b.name || b.title || 'Достижение';
  const title = b.title || name;
  const description = b.description || '';
  const icon = b.icon || '🏆';
  const color = b.color || '#c49c48';
  const condition_type = b.condition_type || b.conditionType || 'manual';
  const condition_value = b.condition_value != null ? String(b.condition_value) : (b.conditionValue != null ? String(b.conditionValue) : '');
  const reward_coins = parseInt(b.reward_coins ?? b.rewardCoins ?? 0, 10) || 0;
  const is_active = b.is_active === false || b.is_active === 0 ? 0 : 1;
  try {
    await db.run(
      `INSERT INTO achievements (id, name, title, description, icon, color, condition_type, condition_value, reward_coins, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         name=excluded.name, title=excluded.title, description=excluded.description,
         icon=excluded.icon, color=excluded.color, condition_type=excluded.condition_type,
         condition_value=excluded.condition_value, reward_coins=excluded.reward_coins, is_active=excluded.is_active`,
      id, name, title, description, icon, color, condition_type, condition_value, reward_coins, is_active
    );
    res.json({ success: true, id });
  } catch (e) {
    // fallback without new columns
    try {
      await db.run(`INSERT OR REPLACE INTO achievements (id, name, description, icon, color) VALUES (?, ?, ?, ?, ?)`,
        id, name, description, icon, color);
      res.json({ success: true, id, limited: true });
    } catch (e2) {
      res.status(500).json({ error: e2.message });
    }
  }
});

app.delete('/api/admin/achievements/:id', checkAdminPass, async (req, res) => {
  try {
    await db.run('DELETE FROM user_achievements WHERE achievement_id = ?', req.params.id);
    await db.run('DELETE FROM achievements WHERE id = ?', req.params.id);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/achievements/award', checkAdminPass, async (req, res) => {
  const { userId, achievementId } = req.body || {};
  try {
    await db.run('INSERT OR IGNORE INTO user_achievements (user_id, achievement_id) VALUES (?, ?)', userId, achievementId);
    const ach = await db.get('SELECT reward_coins FROM achievements WHERE id = ?', achievementId);
    if (ach?.reward_coins) {
      await addCoins(userId, ach.reward_coins, 'achievement:' + (ach.id || ''));
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/** Бот / внутренние хуки: отметить квест (расписание и т.п.) */
app.post('/api/internal/quest-complete', requireInternalSecret, async (req, res) => {
  const userId = parseInt(req.body?.userId ?? req.body?.user_id, 10);
  const questId = String(req.body?.questId || req.body?.quest_id || '');
  if (!userId || !questId) return res.status(400).json({ error: 'bad request' });
  try {
    const day = new Date().toISOString().slice(0, 10);
    await db.run(
      `INSERT INTO daily_progress (user_id, day, quest_id, done) VALUES (?, ?, ?, 1)
       ON CONFLICT(user_id, day, quest_id) DO UPDATE SET done = 1`,
      userId, day, questId
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// ==========================================
// ===== АДМИНКА МАГАЗИНА =====
// ==========================================
app.get('/api/admin/shop', checkAdminPass, async (req, res) => {
  const items = await db.all('SELECT * FROM shop_items ORDER BY category, price');
  res.json(items);
});

app.post('/api/admin/shop', checkAdminPass, async (req, res) => {
  const { id, name, description, price, category, icon, max_per_user, image_url, metadata } = req.body;
  try {
    // PNG/GIF рамки: не храним base64 в БД
    if (req.body && typeof req.body.image_url === 'string' && req.body.image_url.startsWith('data:image/')) {
      try {
        req.body.image_url = materializeDataUrl(req.body.image_url, req.body.category === 'frame' ? 'frames' : 'icons');
      } catch (upErr) {
        return res.status(400).json({ error: upErr.message || 'Ошибка загрузки файла' });
      }
    }
    
    const existing = await db.get('SELECT id FROM shop_items WHERE id = ?', id);
    if (existing) {
      if (price !== undefined) {
        await db.run('UPDATE shop_items SET price = ? WHERE id = ?', price, id);
      }
    } else {
      await db.run(
        `INSERT INTO shop_items (id, name, description, price, category, icon, image_url, max_per_user, is_active, metadata) 
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        id, name, description || '', price, category, icon, image_url || null, max_per_user || 0, metadata ? JSON.stringify(metadata) : null
      );
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/shop/:id', checkAdminPass, async (req, res) => {
  await db.run('DELETE FROM shop_items WHERE id = ?', req.params.id);
  res.json({ success: true });
});

app.post('/api/admin/award', checkAdminPass, async (req, res) => {
  try {
    const userId = String(req.body?.userId ?? req.body?.user_id ?? '').trim();
    const amountRaw = req.body?.amount;
    const reason = String(req.body?.reason || 'Начисление вручную').slice(0, 200);
    if (!userId) return res.status(400).json({ error: 'Укажи user_id' });
    if (amountRaw === undefined || amountRaw === null || amountRaw === '') {
      return res.status(400).json({ error: 'Укажи сумму (+N или -N)' });
    }
    const amount = Number(amountRaw);
    if (!Number.isFinite(amount) || Math.trunc(amount) === 0) {
      return res.status(400).json({ error: 'Сумма должна быть числом ≠ 0' });
    }
    const bal = await addCoins(userId, amount, reason);
    res.json({ success: true, newBalance: bal, userId, amount: Math.trunc(amount) });
  } catch (e) {
    if (e && e.code === 'user_not_found') {
      return res.status(404).json({ error: 'Пользователь не найден в БД' });
    }
    console.error('admin award', e);
    res.status(500).json({ error: e.message || 'server_error' });
  }
});


// ===== АНАЛИТИКА ДЛЯ НАЧАЛЬСТВА =====


app.get('/api/admin/auth-check', (req, res) => {
  const expected = normalizeSecret(
    process.env.WEB_DEAN_PASSWORD || process.env.ADMIN_PASSWORD || process.env.WEB_ADMIN_PASSWORD || ''
  );
  const pass = normalizeSecret(req.headers['x-admin-pass'] || '');
  res.json({
    envPasswordSet: !!expected && expected !== 'deanweb2025',
    envPasswordLength: expected ? expected.length : 0,
    providedLength: pass.length,
    match: !!(expected && pass && pass === expected),
    tip: !expected || expected === 'deanweb2025'
      ? 'WEB_DEAN_PASSWORD не задан в process.env — проверь .env и ecosystem.config / pm2 restart'
      : (pass === expected ? 'OK' : 'Пароли не совпадают (смотри длины). Часто: кавычки в .env или старый process без restart')
  });
});

app.get('/api/admin/user-balance-history', checkAdminPass, async (req, res) => {
  const userId = parseInt(req.query.user_id || req.query.userId, 10);
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  try {
    try {
      await db.exec(`
        CREATE TABLE IF NOT EXISTS coin_transactions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL,
          amount INTEGER NOT NULL,
          reason TEXT,
          created_at TEXT DEFAULT (datetime('now'))
        )
      `);
    } catch (_) {}
    const user = await db.get(
      `SELECT user_id, full_name, name, nickname, group_name, coins, dekant_authorized
       FROM users WHERE user_id = ?`,
      userId
    );
    if (!user) return res.status(404).json({ error: 'user not found' });
    const rows = await db.all(
      `SELECT id, amount, reason, created_at
       FROM coin_transactions
       WHERE user_id = ?
       ORDER BY datetime(created_at) DESC, id DESC
       LIMIT 500`,
      userId
    );
    const sumIn = rows.filter(r => r.amount > 0).reduce((s, r) => s + r.amount, 0);
    const sumOut = rows.filter(r => r.amount < 0).reduce((s, r) => s + r.amount, 0);
    res.json({
      user,
      summary: { credited: sumIn, spent: sumOut, balance: user.coins },
      history: rows
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/admin/analytics', checkAdminPass, async (req, res) => {
  try {
    const days = Math.min(parseInt(req.query.days) || 14, 90);

    const totalUsers = (await db.get(`SELECT COUNT(*) as c FROM users`))?.c || 0;
    const authorized = (await db.get(`SELECT COUNT(*) as c FROM users WHERE dekant_authorized = 1`))?.c || 0;
    const withChat = (await db.get(`SELECT COUNT(*) as c FROM users WHERE chat_id IS NOT NULL`))?.c || 0;
    const unauthorized = Math.max(totalUsers - authorized, 0);

    const dauToday = (await db.get(`
      SELECT COUNT(*) as c FROM users
      WHERE date(last_seen) = date('now', 'localtime') OR date(last_seen) = date('now')
    `))?.c || 0;

    // Открытия миниаппы: только явные track-open (1 заход = 1 event)
    const miniappToday = (await db.get(`
      SELECT COUNT(DISTINCT user_id) as c FROM analytics_events
      WHERE event = 'miniapp_open' AND date(created_at) = date('now')
    `))?.c || 0;

    const miniappAll = (await db.get(`
      SELECT COUNT(DISTINCT user_id) as c FROM analytics_events
      WHERE event = 'miniapp_open' AND user_id IS NOT NULL
    `))?.c || 0;

    const miniappOpensAll = (await db.get(`
      SELECT COUNT(*) as c FROM (
        SELECT user_id,
               strftime('%Y-%m-%d %H', created_at) AS hh,
               (CAST(strftime('%M', created_at) AS INTEGER) / 10) AS bucket
        FROM analytics_events
        WHERE event = 'miniapp_open' AND user_id IS NOT NULL
        GROUP BY user_id, date(created_at), hh, bucket
      )
    `))?.c || 0;

    // Онлайн по часам за сегодня: уники с presence/open в каждом часе
    const concurrentToday = [];
    for (let h = 0; h < 24; h++) {
      const hh = String(h).padStart(2, '0');
      const row = await db.get(
        `SELECT COUNT(DISTINCT user_id) as c FROM analytics_events
         WHERE date(created_at) = date('now')
           AND strftime('%H', created_at) = ?
           AND event IN ('miniapp_open', 'miniapp_presence')
           AND user_id IS NOT NULL`,
        hh
      );
      concurrentToday.push({ hour: h, label: hh + ':00', users: row?.c || 0 });
    }
    // текущий онлайн: presence за последние 5 минут
    const onlineNow = (await db.get(
      `SELECT COUNT(DISTINCT user_id) as c FROM analytics_events
       WHERE event = 'miniapp_presence'
         AND user_id IS NOT NULL
         AND created_at >= datetime('now', '-5 minutes')`
    ))?.c || 0;



    const wheelUnique = (await db.get(`SELECT COUNT(DISTINCT user_id) as c FROM wheel_spins`))?.c || 0;
    const wheelTotal = (await db.get(`SELECT COUNT(*) as c FROM wheel_spins`))?.c || 0;
    const wheelToday = (await db.get(`
      SELECT COUNT(*) as c FROM wheel_spins WHERE date(spun_at) = date('now')
    `))?.c || 0;
    const wheelUniqueToday = (await db.get(`
      SELECT COUNT(DISTINCT user_id) as c FROM wheel_spins WHERE date(spun_at) = date('now')
    `))?.c || 0;

    const pct = (num, den) => {
      const d = Number(den) || 0;
      if (d <= 0) return 0;
      return Math.round((Number(num) / d) * 1000) / 10;
    };
    // % лудоманов по разным базам (для переключателя в UI)
    const ludomanPctOfAuthorized = pct(wheelUnique, authorized);
    const ludomanPctOfTotal = pct(wheelUnique, totalUsers);
    const ludomanPctOfMiniapp = pct(wheelUnique, miniappAll);
    const ludomanPct = ludomanPctOfAuthorized; // совместимость

    const purchasesAll = (await db.get(`SELECT COUNT(*) as c FROM user_purchases`))?.c || 0;
    const purchasesToday = (await db.get(`
      SELECT COUNT(*) as c FROM user_purchases WHERE date(purchased_at) = date('now')
    `))?.c || 0;

    const coinsSum = (await db.get(`SELECT COALESCE(SUM(coins),0) as s FROM users`))?.s || 0;
    const coinsAvg = authorized
      ? Math.round(((await db.get(`SELECT AVG(coins) as a FROM users WHERE dekant_authorized = 1`))?.a || 0))
      : 0;

    const refCount = (await db.get(`SELECT COUNT(*) as c FROM users WHERE referred_by IS NOT NULL`))?.c || 0;

    // серия по дням
    const dayRows = await db.all(`
      WITH RECURSIVE days(d) AS (
        SELECT date('now', ?)
        UNION ALL
        SELECT date(d, '+1 day') FROM days WHERE d < date('now')
      )
      SELECT d FROM days
    `, `-${days - 1} days`);

    const series = [];
    for (const row of dayRows) {
      const d = row.d;
      const active = (await db.get(`SELECT COUNT(*) as c FROM users WHERE date(last_seen) = date(?)`, d))?.c || 0;
      const mini = (await db.get(`
        SELECT COUNT(DISTINCT user_id) as c FROM analytics_events
        WHERE event = 'miniapp_open' AND date(created_at) = date(?)
      `, d))?.c || 0;
      // «Открытия» = сессии ~10 мин (как кулдаун), а не сырой spam events
      const miniOpens = (await db.get(`
        SELECT COUNT(*) as c FROM (
          SELECT user_id,
                 strftime('%Y-%m-%d %H', created_at) AS hh,
                 (CAST(strftime('%M', created_at) AS INTEGER) / 10) AS bucket
          FROM analytics_events
          WHERE event = 'miniapp_open' AND date(created_at) = date(?)
            AND user_id IS NOT NULL
          GROUP BY user_id, hh, bucket
        )
      `, d))?.c || 0;
      const spins = (await db.get(`SELECT COUNT(*) as c FROM wheel_spins WHERE date(spun_at) = date(?)`, d))?.c || 0;
      const spinUsers = (await db.get(`
        SELECT COUNT(DISTINCT user_id) as c FROM wheel_spins WHERE date(spun_at) = date(?)
      `, d))?.c || 0;
      const regs = (await db.get(`
        SELECT COUNT(*) as c FROM users
        WHERE created_at IS NOT NULL AND date(created_at) = date(?)
      `, d))?.c || 0;
      // fallback если created_at пустой у старых юзеров — не раздуваем график last_seen

      const buys = (await db.get(`
        SELECT COUNT(*) as c FROM user_purchases WHERE date(purchased_at) = date(?)
      `, d))?.c || 0;
      series.push({ date: d, day: d, active, miniapp: mini, miniOpens, spins, spinUsers, registrations: regs, regs, purchases: buys });
    }

    // топ по коинам
    const topCoins = await db.all(`
      SELECT user_id, COALESCE(nickname, full_name, name) as name, coins, group_name
      FROM users WHERE dekant_authorized = 1
      ORDER BY coins DESC LIMIT 15
    `);

    // топ лудоманов
    const topLudomans = await db.all(`
      SELECT w.user_id, COUNT(*) as spins,
        COALESCE(u.nickname, u.full_name, u.name, 'ID '||w.user_id) as name,
        u.group_name, u.coins
      FROM wheel_spins w
      LEFT JOIN users u ON u.user_id = w.user_id
      GROUP BY w.user_id
      ORDER BY spins DESC
      LIMIT 15
    `);

    // история заходов в миниапп (последние)
    
    let purchaseHistory = [];
    try {
      purchaseHistory = await db.all(`
        SELECT up.purchased_at, up.user_id, up.item_id,
               si.name as item_name, si.price, si.category, si.icon,
               u.full_name, u.nickname, u.name, u.group_name
        FROM user_purchases up
        LEFT JOIN shop_items si ON si.id = up.item_id
        LEFT JOIN users u ON u.user_id = up.user_id
        ORDER BY up.purchased_at DESC
        LIMIT 100
      `);
    } catch (e) {
      console.warn('purchaseHistory', e.message);
      purchaseHistory = [];
    }

let visitHistory = await db.all(`
      SELECT e.user_id, e.created_at,
        COALESCE(u.nickname, u.full_name, u.name, 'ID '||e.user_id) as name,
        u.group_name
      FROM analytics_events e
      LEFT JOIN users u ON u.user_id = e.user_id
      WHERE e.event = 'miniapp_open'
      ORDER BY e.created_at DESC
      LIMIT 80
    `);
    if (!visitHistory.length) {
      // пока events пустые — показываем активность по колесу как заходы в миниапп
      visitHistory = await db.all(`
        SELECT w.user_id, w.spun_at as created_at,
          COALESCE(u.nickname, u.full_name, u.name, 'ID '||w.user_id) as name,
          u.group_name
        FROM wheel_spins w
        LEFT JOIN users u ON u.user_id = w.user_id
        ORDER BY w.spun_at DESC
        LIMIT 80
      `);
    }

    // последние спины колеса
    let spinHistory = await db.all(`
      SELECT w.user_id, w.prize_name, w.prize_type, w.prize_value, w.spun_at,
        COALESCE(u.nickname, u.full_name, u.name, 'ID '||w.user_id) as name
      FROM wheel_spins w
      LEFT JOIN users u ON u.user_id = w.user_id
      ORDER BY w.spun_at DESC
      LIMIT 50
    `);
    spinHistory = mapTimeFields(spinHistory, ['spun_at']);

    // последние «активности» по last_seen
    const recentSeen = await db.all(`
      SELECT user_id, COALESCE(nickname, full_name, name) as name, group_name, last_seen, coins,
        dekant_authorized
      FROM users
      WHERE last_seen IS NOT NULL
      ORDER BY last_seen DESC
      LIMIT 40
    `);

    // призы колеса — распределение
    const prizeDist = await db.all(`
      SELECT prize_name, COUNT(*) as c
      FROM wheel_spins
      GROUP BY prize_name
      ORDER BY c DESC
      LIMIT 12
    `);

    // покупки по категориям
    const buyCats = await db.all(`
      SELECT COALESCE(si.category, 'other') as category, COUNT(*) as c
      FROM user_purchases up
      JOIN shop_items si ON si.id = up.item_id
      GROUP BY si.category
      ORDER BY c DESC
    `);

    visitHistory = mapTimeFields(visitHistory, ['created_at', 'spun_at']);
    purchaseHistory = mapTimeFields(purchaseHistory, ['purchased_at']);
    const recentSeenMsk = mapTimeFields(recentSeen, ['last_seen']);

    // --- extra metrics ---
    let wau = 0, mau = 0, new7 = 0, new30 = 0, avgSpins = 0, medianCoins = 0;
    let facultyDist = [], groupTop = [], hourlyOpens = [];
    try {
      wau = (await db.get(`
        SELECT COUNT(*) as c FROM users
        WHERE last_seen IS NOT NULL AND datetime(last_seen) >= datetime('now', '-7 days')
      `))?.c || 0;
      mau = (await db.get(`
        SELECT COUNT(*) as c FROM users
        WHERE last_seen IS NOT NULL AND datetime(last_seen) >= datetime('now', '-30 days')
      `))?.c || 0;
      new7 = (await db.get(`
        SELECT COUNT(*) as c FROM users
        WHERE created_at IS NOT NULL AND date(created_at) >= date('now', '-7 days')
      `))?.c || 0;
      new30 = (await db.get(`
        SELECT COUNT(*) as c FROM users
        WHERE created_at IS NOT NULL AND date(created_at) >= date('now', '-30 days')
      `))?.c || 0;
      avgSpins = wheelUnique ? Math.round((wheelTotal / wheelUnique) * 10) / 10 : 0;
      const mid = await db.get(`
        SELECT coins FROM users WHERE dekant_authorized = 1 AND coins IS NOT NULL
        ORDER BY coins LIMIT 1 OFFSET (
          SELECT COUNT(*)/2 FROM users WHERE dekant_authorized = 1 AND coins IS NOT NULL
        )
      `);
      medianCoins = mid?.coins || 0;
      facultyDist = await db.all(`
        SELECT COALESCE(CAST(faculty_id AS TEXT), '?') as faculty_id, COUNT(*) as c
        FROM users WHERE dekant_authorized = 1
        GROUP BY faculty_id ORDER BY c DESC
      `);
      groupTop = await db.all(`
        SELECT COALESCE(group_name, '—') as group_name, COUNT(*) as c
        FROM users WHERE dekant_authorized = 1 AND group_name IS NOT NULL AND group_name != ''
        GROUP BY group_name ORDER BY c DESC LIMIT 12
      `);
      hourlyOpens = await db.all(`
        SELECT CAST(strftime('%H', created_at) AS INTEGER) as hour, COUNT(*) as c
        FROM analytics_events
        WHERE event = 'miniapp_open' AND date(created_at) >= date('now', '-7 days')
        GROUP BY hour ORDER BY hour
      `);
    } catch (eExtra) {
      console.warn('analytics extra', eExtra.message);
    }

    res.json({
      generatedAt: new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', hour12: false }),

      summary: {
        totalUsers, authorized, unauthorized, withChat,
        dauToday, miniappToday, miniappAll, miniappOpensAll,
        onlineNow,
        wheelUnique, wheelTotal, wheelToday, wheelUniqueToday,
        ludomanPct, ludomanPctOfAuthorized, ludomanPctOfTotal, ludomanPctOfMiniapp,
        purchasesAll, purchasesToday, coinsSum, coinsAvg, refCount,
        wau, mau, new7, new30, avgSpins, medianCoins,
        stickiness: pct(dauToday, mau),
        conversionAuth: pct(authorized, totalUsers),
        conversionMiniapp: pct(miniappAll, authorized),
        conversionWheelFromMini: pct(wheelUnique, miniappAll),
        opensPerUser: miniappAll ? Math.round((miniappOpensAll / miniappAll) * 10) / 10 : 0
      },
      concurrentToday,
      series,
      topCoins,
      topLudomans,
      visitHistory,
      purchaseHistory,
      spinHistory,
      recentSeen: recentSeenMsk,
      prizeDist,
      buyCats,
      facultyDist,
      groupTop,
      hourlyOpens,
      heatmap: await (async () => {
        try {
          const rows = await db.all(`
            SELECT CAST(strftime('%w', created_at) AS INTEGER) as dow,
                   CAST(strftime('%H', created_at) AS INTEGER) as hour,
                   COUNT(*) as c
            FROM analytics_events
            WHERE event = 'miniapp_open'
              AND datetime(created_at) >= datetime('now', '-28 days')
            GROUP BY dow, hour
          `);
          return rows;
        } catch { return []; }
      })()
    });
  } catch (e) {
    console.error('analytics', e);
    res.status(500).json({ error: e.message || 'Ошибка аналитики' });
  }
});


/** Разовая зачистка дублей miniapp_open (оставить 1 на юзера / 10 мин) */
app.post('/api/admin/cleanup-miniapp-opens', checkAdminPass, async (req, res) => {
  try {
    const rows = await db.all(`
      SELECT id, user_id, created_at FROM analytics_events
      WHERE event = 'miniapp_open' AND user_id IS NOT NULL
      ORDER BY user_id, created_at, id
    `);
    const keep = new Set();
    const lastTs = new Map();
    const COOL = 10 * 60 * 1000;
    for (const r of rows) {
      const t = Date.parse(String(r.created_at).replace(' ', 'T') + 'Z');
      const prev = lastTs.get(r.user_id);
      if (prev == null || isNaN(t) || t - prev >= COOL) {
        keep.add(r.id);
        lastTs.set(r.user_id, isNaN(t) ? Date.now() : t);
      }
    }
    const drop = rows.filter(r => !keep.has(r.id)).map(r => r.id);
    let deleted = 0;
    const chunk = 400;
    for (let i = 0; i < drop.length; i += chunk) {
      const part = drop.slice(i, i + chunk);
      if (!part.length) continue;
      await db.run(`DELETE FROM analytics_events WHERE id IN (${part.map(() => '?').join(',')})`, ...part);
      deleted += part.length;
    }
    res.json({ ok: true, kept: keep.size, deleted, total: rows.length });
  } catch (e) {
    console.error('cleanup-miniapp-opens', e);
    res.status(500).json({ error: e.message });
  }
});




/** SQLite datetime('now') = UTC → строка по Москве для UI */
function formatMoscow(ts) {
  if (ts == null || ts === '') return ts;
  if (typeof ts === 'number') {
    return new Date(ts).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', hour12: false });
  }
  let s = String(ts).trim();
  // "2026-12-18 22:56:43" (UTC from SQLite) or ISO
  if (/^\d{4}-\d{2}-\d{2} /.test(s)) s = s.replace(' ', 'T') + 'Z';
  else if (/^\d{4}-\d{2}-\d{2}T/.test(s) && !/[zZ]|[+-]\d{2}/.test(s)) s = s + 'Z';
  const d = new Date(s);
  if (isNaN(d.getTime())) return ts;
  return d.toLocaleString('ru-RU', {
    timeZone: 'Europe/Moscow',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
    hour12: false
  });
}
function mapTimeFields(rows, fields) {
  if (!Array.isArray(rows)) return rows;
  return rows.map(r => {
    const o = { ...r };
    for (const f of fields) {
      if (o[f] != null) o[f] = formatMoscow(o[f]);
    }
    return o;
  });
}


// ===== OPS PANEL (отдельный пароль OPS_PASSWORD) =====
const OPS_ALLOWED = new Set([
  'gateway', 'queue', 'miniapp', 'max-bot', 'max-graffiti-bot',
  'bot', 'stop-graffiti', 'max-web'
]);

function checkOpsPass(req, res, next) {
  const pass = normalizeSecret(req.headers['x-ops-pass'] || req.headers['x-admin-pass'] || '');
  const expected = normalizeSecret(process.env.OPS_PASSWORD || process.env.OPS_ADMIN_PASSWORD || '');
  if (!expected || expected.length < 8) {
    return res.status(503).json({
      error: "ops_disabled",
      message: "OPS_PASSWORD not visible to process. Put it in root .env and run: pm2 restart miniapp --update-env",
      envLen: expected ? expected.length : 0,
      cwd: process.cwd()
    });
  }
  if (!pass || pass !== expected) {
    return res.status(401).json({ error: 'Неверный пароль' });
  }
  next();
}

async function pm2Jlist() {
  try {
    const { stdout } = await execFileAsync('pm2', ['jlist'], { timeout: 12000, maxBuffer: 5 * 1024 * 1024 });
    return JSON.parse(stdout || '[]');
  } catch (e) {
    console.error('pm2 jlist', e.message);
    throw e;
  }
}

app.get('/api/ops/auth-check', checkOpsPass, (req, res) => {
  res.json({
    ok: true,
    opsPasswordSet: true,
    tip: 'Пароль принят'
  });
});

app.get('/api/ops/status', checkOpsPass, async (req, res) => {
  try {
    const list = await pm2Jlist();
    const processes = (Array.isArray(list) ? list : []).map(p => ({
      name: p.name,
      status: p.pm2_env?.status,
      cpu: p.monit?.cpu,
      memory: p.monit?.memory,
      uptime: p.pm2_env?.pm_uptime ? (Date.now() - p.pm2_env.pm_uptime) : null,
      restarts: p.pm2_env?.restart_time,
      pid: p.pid
    }));
    res.json({ pm2: true, processes });
  } catch (e) {
    res.status(500).json({ pm2: false, processes: [], error: e.message });
  }
});

app.post('/api/ops/restart', checkOpsPass, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!OPS_ALLOWED.has(name)) {
    return res.status(400).json({ error: 'Процесс не в белом списке', allowed: [...OPS_ALLOWED] });
  }
  // Отвечаем сразу: если рестартим miniapp/queue из этого же процесса —
  // await pm2 убьёт нас до res.json и в UI будет ошибка.
  res.json({ ok: true, name, scheduled: true });

  setTimeout(() => {
    try {
      const child = spawn('pm2', ['restart', name], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
      });
      child.unref();
      console.log('[ops] scheduled pm2 restart', name, 'pid', child.pid);
    } catch (e) {
      console.error('[ops] pm2 restart spawn failed', name, e.message);
    }
  }, 400);
});

function tailFile(file, maxLines) {
  try {
    if (!fs.existsSync(file)) return '';
    const raw = fs.readFileSync(file, 'utf8');
    const arr = raw.split(/\r?\n/);
    return arr.slice(Math.max(0, arr.length - maxLines)).join('\n');
  } catch (_) {
    return '';
  }
}

/** Читаем out + error из ~/.pm2/logs (не только err) */
async function readPm2Logs(name, lines) {
  const n = Math.max(20, Math.min(Number(lines) || 60, 300));
  const home = process.env.HOME || '/root';
  const bases = [
    path.join(home, '.pm2', 'logs'),
    path.join('/var/www/sleepy_cat', '.pm2', 'logs'),
    path.join(process.cwd(), '..', '.pm2', 'logs'),
  ];
  let outLog = '', errLog = '';
  for (const base of bases) {
    const outP = path.join(base, name + '-out.log');
    const errP = path.join(base, name + '-error.log');
    // pm2 иногда пишет имя с суффиксом id: name-out-0.log
    const candidatesOut = [outP, path.join(base, name + '-out-0.log')];
    const candidatesErr = [errP, path.join(base, name + '-error-0.log')];
    for (const p of candidatesOut) {
      const chunk = tailFile(p, n);
      if (chunk) { outLog = chunk; break; }
    }
    for (const p of candidatesErr) {
      const chunk = tailFile(p, Math.ceil(n / 2));
      if (chunk) { errLog = chunk; break; }
    }
    if (outLog || errLog) break;
  }

  // fallback: pm2 logs --out / --err
  if (!outLog && !errLog) {
    try {
      const { stdout } = await execFileAsync(
        'pm2', ['logs', name, '--lines', String(n), '--nostream', '--raw', '--out'],
        { timeout: 10000, maxBuffer: 2 * 1024 * 1024 }
      );
      outLog = (stdout || '').trim();
    } catch (e) {
      outLog = ((e.stdout || '') + (e.stderr || '')).trim();
    }
    try {
      const { stdout } = await execFileAsync(
        'pm2', ['logs', name, '--lines', String(Math.ceil(n / 2)), '--nostream', '--raw', '--err'],
        { timeout: 10000, maxBuffer: 2 * 1024 * 1024 }
      );
      errLog = (stdout || '').trim();
    } catch (e) {
      errLog = ((e.stdout || '') + (e.stderr || '')).trim();
    }
  }

  const parts = [];
  if (outLog) parts.push('—— OUT ——\n' + outLog);
  if (errLog) parts.push('—— ERROR ——\n' + errLog);
  if (!parts.length) return '(логов нет или pm2 logs пуст)';
  return parts.join('\n\n');
}

app.get('/api/ops/logs', checkOpsPass, async (req, res) => {
  const name = String(req.query.name || '').trim();
  const lines = Math.min(parseInt(req.query.lines, 10) || 80, 300);
  if (!OPS_ALLOWED.has(name)) {
    return res.status(400).json({ error: 'Процесс не в белом списке' });
  }
  const logs = await readPm2Logs(name, lines);
  res.json({ name, logs, at: new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }), tz: 'Europe/Moscow' });
});

/** Логи всех процессов одним запросом */
app.get('/api/ops/logs-all', checkOpsPass, async (req, res) => {
  const lines = Math.min(parseInt(req.query.lines, 10) || 60, 200);
  let names = [];
  try {
    const list = await pm2Jlist();
    names = (Array.isArray(list) ? list : []).map(p => p.name).filter(n => OPS_ALLOWED.has(n));
  } catch (_) {}
  if (!names.length) names = [...OPS_ALLOWED];

  const out = {};
  await Promise.all(names.map(async (name) => {
    out[name] = await readPm2Logs(name, lines);
  }));
  res.json({
    at: new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' }),
    atIso: new Date().toISOString(),
    tz: 'Europe/Moscow',
    lines,
    logs: out
  });
});

app.post('/api/ops/broadcast/preview', checkOpsPass, async (req, res) => {
  try {
    const onlyAuth = !!req.body?.onlyAuth;
    const onlyNoAuth = !!req.body?.onlyNoAuth;
    let sql = `SELECT COUNT(*) as c,
      SUM(CASE WHEN dekant_authorized = 1 THEN 1 ELSE 0 END) as authorized,
      SUM(CASE WHEN dekant_authorized = 1 THEN 0 ELSE 1 END) as unauthorized
      FROM users WHERE user_id IS NOT NULL`;
    if (onlyAuth && !onlyNoAuth) sql += ` AND CAST(COALESCE(dekant_authorized, 0) AS INTEGER) = 1`;
    if (onlyNoAuth && !onlyAuth) sql += ` AND CAST(COALESCE(dekant_authorized, 0) AS INTEGER) != 1`;
    const row = await db.get(sql);
    res.json({
      count: row?.c || 0,
      authorized: row?.authorized || 0,
      unauthorized: row?.unauthorized || 0
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/ops/broadcast', checkOpsPass, async (req, res) => {
  const text = String(req.body?.text || '').trim();
  const imageData = req.body?.image || null;
  const onlyAuth = !!req.body?.onlyAuth;
  const onlyNoAuth = !!req.body?.onlyNoAuth;
  if (!text && !imageData) return res.status(400).json({ error: 'Нужен текст или картинка' });

  try {
    let sql = `SELECT user_id, chat_id, dekant_authorized FROM users WHERE user_id IS NOT NULL`;
    if (onlyAuth && !onlyNoAuth) sql += ` AND CAST(COALESCE(dekant_authorized, 0) AS INTEGER) = 1`;
    if (onlyNoAuth && !onlyAuth) sql += ` AND CAST(COALESCE(dekant_authorized, 0) AS INTEGER) != 1`;
    const users = await db.all(sql);
    console.log('[broadcast] recipients', users.length, 'onlyAuth', onlyAuth, 'onlyNoAuth', onlyNoAuth);

    let imagePath = null;
    let imageUrl = null;
    let imageAttachment = null;

    if (imageData && String(imageData).startsWith('data:image')) {
      const m = String(imageData).match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (!m) return res.status(400).json({ error: 'Плохой dataURL картинки' });
      const ext = (m[1].split('/')[1] || 'png').replace('jpeg', 'jpg');
      const dir = path.join(__dirname, 'public', 'uploads', 'broadcast');
      fs.mkdirSync(dir, { recursive: true });
      const fname = `bc_${Date.now()}.${ext}`;
      imagePath = path.join(dir, fname);
      fs.writeFileSync(imagePath, Buffer.from(m[2], 'base64'));
      imageUrl = '/uploads/broadcast/' + fname;
    }

    // Подготовка вложения через MAX uploadImage (как в доке)
    async function ensureImageAttachment() {
      if (!imagePath) return null;
      if (imageAttachment) return imageAttachment;
      try {
        if (bot?.api?.uploadImage) {
          const uploaded = await bot.api.uploadImage({ source: imagePath });
          imageAttachment = typeof uploaded?.toJson === 'function' ? uploaded.toJson() : uploaded;
          return imageAttachment;
        }
      } catch (e) {
        console.warn('[broadcast] uploadImage via bot failed', e.message);
      }
      // fallback: публичный URL
      const base = (process.env.PUBLIC_BASE_URL || process.env.WEB_BASE_URL || 'https://max.kgsxa.ru').replace(/\/$/, '');
      return { type: 'image', payload: { url: base + imageUrl } };
    }

    const token =
      process.env.BOT_TOKEN ||
      process.env.MAX_BOT_TOKEN ||
      process.env.TOKEN ||
      '';

    async function sendViaHttp(userId, body) {
      if (!token) throw new Error('BOT_TOKEN not in env of miniapp');
      const urls = [
        `https://platform-api.max.ru/messages?user_id=${userId}`,
        `https://platform-api2.max.ru/messages?user_id=${userId}`,
      ];
      let lastErr = null;
      for (const url of urls) {
        try {
          const r = await fetch(url, {
            method: 'POST',
            headers: {
              Authorization: token,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
          });
          const txt = await r.text();
          if (!r.ok) {
            lastErr = new Error(`HTTP ${r.status}: ${txt.slice(0, 180)}`);
            continue;
          }
          return true;
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr || new Error('send failed');
    }

    async function sendOne(userId) {
      const uid = Number(userId);
      if (!Number.isFinite(uid)) throw new Error('bad user_id');

      const att = await ensureImageAttachment();
      const payload = { text: text || (att ? '📷' : '') };
      if (att) payload.attachments = [att];

      // 1) bot.api если живой
      try {
        if (bot?.api?.sendMessageToUser) {
          await bot.api.sendMessageToUser(uid, payload.text, att ? { attachments: [att] } : {});
          return 'bot.api';
        }
      } catch (e) {
        console.warn('[broadcast] bot.api fail', uid, e.message);
      }

      // 2) utils
      try {
        const utils = await import('../src/utils.js');
        if (utils.sendMessageToUser) {
          await utils.sendMessageToUser(uid, payload.text, att ? { attachments: [att] } : {});
          return 'utils';
        }
      } catch (e) {
        console.warn('[broadcast] utils fail', uid, e.message);
      }

      // 3) прямой HTTP к platform-api
      await sendViaHttp(uid, payload);
      return 'http';
    }

    let ok = 0, fail = 0;
    const failErrors = [];
    for (const u of users) {
      try {
        await sendOne(u.user_id);
        ok++;
      } catch (e) {
        fail++;
        if (failErrors.length < 10) {
          failErrors.push({ user_id: u.user_id, error: String(e.message || e).slice(0, 160) });
        }
      }
      if ((ok + fail) % 10 === 0) await new Promise(r => setTimeout(r, 350));
    }

    try {
      await trackEvent(null, 'ops_broadcast', { ok, fail, total: users.length, hasImage: !!imagePath });
    } catch (_) {}

    res.json({
      ok,
      fail,
      total: users.length,
      imageUrl,
      failErrors,
      tokenPresent: !!token,
    });
  } catch (e) {
    console.error('broadcast', e);
    res.status(500).json({ error: e.message });
  }
});

app.get(['/admin-ops', '/admin-ops/', '/admin-ops.html'], (req, res) => {
  const candidates = [
    path.join(__dirname, 'public', 'admin-ops.html'),
    path.join(__dirname, 'admin-ops.html'),
    path.join(process.cwd(), 'public', 'admin-ops.html'),
    path.join(process.cwd(), 'admin-ops.html'),
  ];
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) return res.sendFile(p);
    } catch (_) {}
  }
  res.status(404).type('text/plain').send(
    'admin-ops.html не найден.\n' +
    'Положи файл в web/public/admin-ops.html и сделай: pm2 restart miniapp\n' +
    'Искали:\n' + candidates.join('\n')
  );
});


app.get('/admin-stats', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-stats.html')));


app.get('/admin-shop', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-shop.html')));
app.get('/admin-db', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-db.html')));

// ===== Старый профиль (для совместимости) =====
app.get('/api/miniapp/user-profile', async (req, res) => {
  const userId = parseInt(req.query.user_id);
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  const user = await db.get('SELECT full_name, name, group_name, faculty_id, course FROM users WHERE user_id = ?', userId);
  if (!user) return res.json({ full_name: null, group: null, faculty_id: null, course: null });

  let { faculty_id, course } = user;
  const groupName = user.group_name;
  if ((!faculty_id || !course) && groupName) {
    const match = groupName.match(/^(\d)(\d)\d?/);
    if (match) { faculty_id = faculty_id || match[1]; course = course || match[2]; }
  }
  res.json({ full_name: user.full_name || user.name || null, group: user.group_name || null, faculty_id: faculty_id || null, course: course || null });
});

function generateSlots(dateStr) {
  const now = new Date();
  const isToday = (dateStr === now.toLocaleDateString('ru-RU'));
  const slots = [];
  for (let hour = 8; hour < 17; hour++) {
    for (let min = 0; min < 60; min += 5) {
      const time = `${hour.toString().padStart(2, '0')}:${min.toString().padStart(2, '0')}`;
      if (isToday) {
        const currentTime = `${now.getHours().toString().padStart(2, '0')}:${now.getMinutes().toString().padStart(2, '0')}`;
        if (time <= currentTime) continue;
      }
      slots.push(time);
    }
  }
  return slots;
}

app.get('/api/miniapp/slots', async (req, res) => {
  const { date } = req.query;
  if (!date) return res.status(400).json({ error: 'date required' });
  const allSlots = generateSlots(date);
  const freeSlots = [];
  for (const time of allSlots) { if (await isTimeSlotFree(date, time)) freeSlots.push(time); }
  res.json(freeSlots);
});

app.get('/api/miniapp/weekly-schedule', async (req, res) => {
  const groupName = req.query.group;
  if (!groupName) return res.status(400).json({ error: 'group required' });
  const group = groupsList.find(g => g.name === groupName);
  if (!group) return res.status(404).json({ error: 'Группа не найдена' });
  try {
    const { fetchScheduleData } = await import('../src/services/schedule.js');
    const scheduleData = await fetchScheduleData(group.url);
    if (!scheduleData || scheduleData.length === 0) return res.json({ group: groupName, days: [] });
    const days = scheduleData.map(day => ({ day: day.date, pairs: day.lessons.map(l => ({ time: l.pairInfo.split(' ')[0], subject: l.lessonText, teacher: '' })) }));
    res.json({ group: groupName, days });
  } catch (e) { res.status(500).json({ error: 'Не удалось загрузить расписание' }); }
});

app.get('/miniapp', (req, res) => res.sendFile(path.join(__dirname, 'public', 'miniapp.html')));
app.get('/api/miniapp/groups', (req, res) => res.json(groupsList.map(g => ({ name: g.name }))));

// ===== API ДЛЯ ЖАЛОБ (ОШИБОК) =====


async function ensureChatTable() {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      text TEXT NOT NULL,
      needs_mod INTEGER DEFAULT 0,
      flagged_reason TEXT,
      deleted INTEGER DEFAULT 0,
      deleted_by TEXT,
      delete_reason TEXT,
      reply_to_id INTEGER,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  try { await db.exec(`ALTER TABLE chat_messages ADD COLUMN delete_reason TEXT`); } catch (_) {}
  try { await db.exec(`ALTER TABLE chat_messages ADD COLUMN reply_to_id INTEGER`); } catch (_) {}
  await db.exec(`
    CREATE TABLE IF NOT EXISTS chat_notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      message_id INTEGER,
      kind TEXT DEFAULT 'reply',
      read INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  try { await db.exec(`CREATE INDEX IF NOT EXISTS idx_chat_notif_user ON chat_notifications(user_id, read)`); } catch (_) {}
}

// ===== MINIAPP CHAT =====
const CHAT_RATE_MS = 5000;
const _chatLast = new Map(); // userId -> ts

const CHAT_BAD = [
  'бля', 'бляд', 'хуй', 'хуё', 'хуе', 'пизд', 'ебан', 'ёбан', 'ебат', 'ёбат',
  'сука', 'суки', 'мудак', 'пидор', 'пидар', 'гандон', 'залуп', 'ебл', 'ёбл',
  'fuck', 'shit', 'bitch', 'asshole'
];


/** Защита чата: XSS / control chars / zalgo / опасные паттерны */
function sanitizeChatText(input) {
  let s = String(input ?? '');
  // убрать null-байты и прочие control (кроме \n \t — их тоже уберём для чата)
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  // нормализация unicode
  try { s = s.normalize('NFC'); } catch (_) {}
  // HTML entities / tags — вырезаем угловые скобки и javascript:
  s = s.replace(/[<>]/g, '');
  s = s.replace(/javascript\s*:/gi, '');
  s = s.replace(/data\s*:\s*text\/html/gi, '');
  s = s.replace(/on\w+\s*=/gi, '');
  // zalgo / combining marks: не больше 2 подряд, общий лимит
  s = s.replace(/(\p{M}{2})\p{M}+/gu, '$1');
  // слишком много combining marks в целом
  const marks = (s.match(/\p{M}/gu) || []).length;
  if (marks > 12) {
    s = s.replace(/\p{M}/gu, '');
  }
  // схлопнуть пробелы
  s = s.replace(/[\t\r\n]+/g, ' ').replace(/ {2,}/g, ' ').trim();
  // лимит длины
  if (s.length > 500) s = s.slice(0, 500);
  return s;
}

function chatLooksHostile(text) {
  const t = String(text || '');
  const reasons = [];
  if (/<\s*script|<\/\s*script|onerror\s*=|onload\s*=|javascript\s*:/i.test(t)) reasons.push('xss');
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(String(text || ''))) reasons.push('control');
  const marks = (t.match(/\p{M}/gu) || []).length;
  if (marks > 20) reasons.push('zalgo');
  return reasons;
}

function chatFlagText(text) {
  const t = String(text || '');
  const low = t.toLowerCase().replace(/ё/g, 'е');
  const reasons = [];
  for (const r of chatLooksHostile(t)) {
    if (!reasons.includes(r)) reasons.push(r);
  }
  for (const w of CHAT_BAD) {
    if (low.includes(w)) { reasons.push('мат'); break; }
  }
  // ссылки
  if (/(https?:\/\/|www\.|t\.me\/|telegram\.me\/|vk\.com\/|max\.ru\/[^\s]+)/i.test(t)) {
    reasons.push('ссылка');
  }
  if (/[a-z0-9-]+\.(ru|com|net|org|io|me|xyz)\b/i.test(t) && /\S+\.\S{2,}/.test(t)) {
    if (!reasons.includes('ссылка')) reasons.push('ссылка');
  }
  return reasons;
}

async function enrichChatUsers(rows) {
  const safeParse = (v) => {
    if (!v) return {};
    if (typeof v === 'object') return v;
    try { return JSON.parse(v); } catch { return {}; }
  };
  const out = [];
  for (const r of rows) {
    const u = await db.get(
      `SELECT user_id, full_name, name, nickname, avatar_url, group_name,
              equipped_frame_id, equipped_prefix_id, equipped_nick_style_id
       FROM users WHERE user_id = ?`,
      r.user_id
    );
    let frame = null, prefix = null, nickStyle = null;
    if (u?.equipped_frame_id) {
      frame = await db.get('SELECT id, name, metadata, image_url FROM shop_items WHERE id = ?', u.equipped_frame_id);
    }
    if (u?.equipped_prefix_id) {
      prefix = await db.get('SELECT id, name, metadata FROM shop_items WHERE id = ?', u.equipped_prefix_id);
    }
    if (u?.equipped_nick_style_id) {
      nickStyle = await db.get('SELECT id, name, metadata FROM shop_items WHERE id = ?', u.equipped_nick_style_id);
    }
    let replyTo = null;
    if (r.reply_to_id) {
      const rt = await db.get(
        `SELECT m.id, m.text, m.user_id, m.deleted,
                COALESCE(u.nickname, u.full_name, u.name, 'ID '||m.user_id) as name
         FROM chat_messages m
         LEFT JOIN users u ON u.user_id = m.user_id
         WHERE m.id = ?`,
        r.reply_to_id
      );
      if (rt) {
        replyTo = {
          id: rt.id,
          text: rt.deleted ? 'Сообщение удалено' : (rt.text || ''),
          user_id: rt.user_id,
          name: rt.name
        };
      }
    }
    out.push({
      id: r.id,
      text: r.text,
      created_at: formatMoscow(r.created_at),
      created_at_raw: r.created_at,
      needs_mod: !!r.needs_mod,
      flagged_reason: r.flagged_reason || null,
      reply_to_id: r.reply_to_id || null,
      reply_to: replyTo,
      deleted: !!r.deleted,
      delete_reason: r.delete_reason || null,
      user: u ? {
        user_id: u.user_id,
        name: u.nickname || u.full_name || u.name || ('ID ' + u.user_id),
        avatar_url: u.avatar_url || null,
        group_name: u.group_name || null,
        frame: frame ? { id: frame.id, name: frame.name, image_url: frame.image_url, metadata: safeParse(frame.metadata) } : null,
        prefix: prefix ? { id: prefix.id, name: prefix.name, metadata: safeParse(prefix.metadata) } : null,
        nickStyle: nickStyle ? { id: nickStyle.id, name: nickStyle.name, metadata: safeParse(nickStyle.metadata) } : null,
      } : {
        user_id: r.user_id,
        name: 'ID ' + r.user_id,
        avatar_url: null,
        frame: null,
        prefix: null,
        nickStyle: null,
      }
    });
  }
  return out;
}


app.post('/api/miniapp/report-error', requireMiniappAuth, async (req, res) => {
  try {
    const userId = String(req.authUserId);
    let text = sanitizeChatText(req.body?.text || req.body?.message || '');
    if (!text) return res.status(400).json({ error: 'Пустой текст' });
    if (text.length > 2000) text = text.slice(0, 2000);
    const image = req.body?.image;
    if (image && String(image).startsWith('data:image')) {
      try {
        const m = String(image).match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,(.+)$/);
        if (m) {
          const ext = (m[1].split('/')[1] || 'png').replace('jpeg', 'jpg');
          const dir = path.join(__dirname, 'public', 'uploads', 'reports');
          fs.mkdirSync(dir, { recursive: true });
          const fname = `rep_${userId}_${Date.now()}.${ext}`;
          fs.writeFileSync(path.join(dir, fname), Buffer.from(m[2], 'base64'));
          const url = '/uploads/reports/' + fname;
          text = text + '\n\n[скрин] ' + url;
        }
      } catch (e) {
        console.warn('report image', e.message);
      }
    }
    const date = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });
    if (typeof addScheduleReport === 'function') {
      await addScheduleReport(userId, 'миниапп', date, 'сообщение об ошибке', text);
    } else {
      await db.run(
        `INSERT INTO schedule_reports (user_id, group_name, date, pair_info, report_text, created_at)
         VALUES (?, 'миниапп', ?, 'сообщение об ошибке', ?, datetime('now'))`,
        userId, date, text
      );
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('report-error', e);
    res.status(500).json({ error: e.message });
  }
});



app.get('/api/miniapp/chat/notifications', requireMiniappAuth, async (req, res) => {
  try {
    await ensureChatTable();
    const userId = String(req.authUserId);
    const row = await db.get(
      `SELECT COUNT(*) as c FROM chat_notifications WHERE user_id = ? AND read = 0`,
      userId
    );
    res.json({ unread: row?.c || 0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/chat/notifications/read', requireMiniappAuth, async (req, res) => {
  try {
    await ensureChatTable();
    const userId = String(req.authUserId);
    await db.run(`UPDATE chat_notifications SET read = 1 WHERE user_id = ? AND read = 0`, userId);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});



// ===== CHESS (мини-игры) =====
async function ensureChessTables() {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS chess_games (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      fen TEXT NOT NULL,
      pgn TEXT,
      status TEXT DEFAULT 'active',
      winner TEXT,
      reward_given INTEGER DEFAULT 0,
      difficulty TEXT DEFAULT 'normal',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_chess_user ON chess_games(user_id, status);
  `);
  try { await db.exec(`ALTER TABLE chess_games ADD COLUMN difficulty TEXT DEFAULT 'normal'`); } catch (_) {}
  try { await db.exec(`ALTER TABLE chess_games ADD COLUMN mode TEXT DEFAULT 'bot'`); } catch (_) {}
  try { await db.exec(`ALTER TABLE chess_games ADD COLUMN black_user_id TEXT`); } catch (_) {}
  try { await db.exec(`ALTER TABLE chess_games ADD COLUMN invite_code TEXT`); } catch (_) {}
  await db.exec(`
    CREATE TABLE IF NOT EXISTS chess_bot_config (
      id TEXT PRIMARY KEY,
      label TEXT,
      elo INTEGER DEFAULT 1000,
      reward INTEGER DEFAULT 5,
      bot_name TEXT,
      avatar TEXT,
      movetime_ms INTEGER DEFAULT 300,
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  // seed defaults if empty
  const defaults = [
    ['easy', 'Лёгкий', 800, 3, 'Новичок', '/chess-bots/easy.png', 50],
    ['normal', 'Средний', 1400, 5, 'Клубный игрок', '/chess-bots/normal.png', 200],
    ['hard', 'GothamChess', 2500, 10, 'Evil Levy', '/chess-bots/hard.png', 900],
  ];
  for (const [id, label, elo, reward, bot_name, avatar, movetime_ms] of defaults) {
    await db.run(
      `INSERT OR IGNORE INTO chess_bot_config (id, label, elo, reward, bot_name, avatar, movetime_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      id, label, elo, reward, bot_name, avatar, movetime_ms
    );
  }
}

const CHESS_DIFFICULTY_FALLBACK = {
  easy:   { reward: 3,  label: 'Лёгкий', elo: 800,  botName: 'Новичок', avatar: '/chess-bots/easy.png', movetime_ms: 50 },
  normal: { reward: 5,  label: 'Средний', elo: 1400, botName: 'Клубный игрок', avatar: '/chess-bots/normal.png', movetime_ms: 200 },
  hard:   { reward: 10, label: 'GothamChess', elo: 2500, botName: 'Evil Levy', avatar: '/chess-bots/hard.png', movetime_ms: 900 },
};

async function getChessDifficultyMap() {
  try {
    await ensureChessTables();
    const rows = await db.all(`SELECT * FROM chess_bot_config`);
    const map = { ...CHESS_DIFFICULTY_FALLBACK };
    for (const r of rows) {
      map[r.id] = {
        reward: Number(r.reward) || 5,
        label: r.label || r.id,
        elo: Number(r.elo) || 1000,
        botName: r.bot_name || r.id,
        avatar: r.avatar || ('/chess-bots/' + r.id + '.png'),
        movetime_ms: Number(r.movetime_ms) || 300
      };
    }
    return map;
  } catch (e) {
    console.warn('getChessDifficultyMap', e.message);
    return { ...CHESS_DIFFICULTY_FALLBACK };
  }
}

async function getChessDiff(id) {
  const map = await getChessDifficultyMap();
  return map[id] || map.normal || CHESS_DIFFICULTY_FALLBACK.normal;
}

// compat alias used by old code paths
const CHESS_DIFFICULTY = CHESS_DIFFICULTY_FALLBACK;

async function getChessUserPublic(userId) {
  if (!userId) return null;
  try {
    const u = await db.get(
      `SELECT user_id, full_name, name, nickname, avatar_url FROM users WHERE user_id = ?`,
      String(userId)
    );
    if (!u) return { userId: String(userId), name: 'Игрок ' + userId, avatar: null };
    return {
      userId: String(u.user_id),
      name: u.nickname || u.full_name || u.name || ('Игрок ' + u.user_id),
      avatar: u.avatar_url || null
    };
  } catch (_) {
    return { userId: String(userId), name: 'Игрок ' + userId, avatar: null };
  }
}



/** Оценка каждого хода (символ как на chess.com) */
function evaluatePlayerMove(chess, move) {
  if (!move) return { key: 'book', symbol: '=', label: 'Книжный', color: '#a3a3a3', bg: '#5a5a5a' };
  const san = move.san || '';

  if (san.includes('#')) {
    return { key: 'brilliant', symbol: '!!', label: 'Блестяще', color: '#fff', bg: '#1baca6' };
  }
  if (move.promotion) {
    return { key: 'great', symbol: '!', label: 'Отлично', color: '#fff', bg: '#5c8bb0' };
  }
  if (move.captured === 'q') {
    return { key: 'great', symbol: '!', label: 'Отлично', color: '#fff', bg: '#5c8bb0' };
  }
  if (san.includes('+') && move.captured) {
    return { key: 'great', symbol: '!', label: 'Отлично', color: '#fff', bg: '#5c8bb0' };
  }
  if (san.includes('+')) {
    return { key: 'good', symbol: '!', label: 'Хороший', color: '#fff', bg: '#81b64c' };
  }
  if (move.captured === 'r' || move.captured === 'n' || move.captured === 'b') {
    return { key: 'good', symbol: '!', label: 'Хороший', color: '#fff', bg: '#81b64c' };
  }
  if (move.captured === 'p') {
    return { key: 'good', symbol: '', label: 'Хороший', color: '#fff', bg: '#81b64c' };
  }
  if (san.includes('O-O')) {
    return { key: 'book', symbol: '=', label: 'Книжный', color: '#fff', bg: '#6b6b6b' };
  }
  // тихие развивающие
  if (move.piece === 'n' || move.piece === 'b') {
    return { key: 'book', symbol: '=', label: 'Книжный', color: '#fff', bg: '#6b6b6b' };
  }
  return { key: 'book', symbol: '=', label: 'Книжный', color: '#fff', bg: '#6b6b6b' };
}

/** Одна фраза после хода (RU + EN) */
function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function chessCommentary({ difficulty, playerMove, botMove, endStatus, isCheck, moveEval }) {
  const diff = difficulty || 'normal';
  const evalKey = moveEval?.key;

  if (diff === 'hard') {
    if (playerMove?.piece === 'r' && botMove?.captured === 'r') {
      return pick([
        'HE SACRIFICES THE ROOOOOOOOOOOOOK 🗣️♜',
        'ОН ЖЕРТВУЕТ ЛАДЬЁЙ!!!',
        'THE ROOOOOOK!!!',
        'ROOK TAKEN. I AM FREE.',
        'Ладья пала. Как и твои надежды.'
      ]);
    }
    if (botMove?.captured === 'r') {
      return pick([
        'HE SACRIFICES THE ROOOOOOOOOOOOOK 🗣️',
        'ROOOOOK YOU MOOOOVED IT',
        'Ладья была вкусной.',
        'That rook was mine the whole time.',
        'Спасибо за ладью, студент.'
      ]);
    }
    if (playerMove?.captured === 'r') {
      return pick([
        'HOW DARE YOU take my rook.',
        'Как ты смеешь трогать мою ладью.',
        'ROOK. ROOK. ROOK.',
        'You took my rook. Unforgivable.',
        'Ладья… это было личное.'
      ]);
    }
    if (playerMove?.san && (playerMove.san.includes('O-O') || playerMove.san.includes('O-O-O'))) {
      return pick([
        'coward.',
        'Рокировка? Трусишка.',
        'Castling? In MY game?',
        'Прячешься за рокировкой…',
        'King safety? Boring.'
      ]);
    }
    if (botMove?.captured === 'q') return pick([
      'Ферзь мой.', 'The queen is mine.', 'Look into my eyes.',
      'Queen down. You are next.', 'Ферзь упал. Дальше король.'
    ]);
    if (playerMove?.captured === 'q') return pick([
      'HOW DARE YOU.', 'Ты забрал ферзя... дерзко.', 'You will not sleep.',
      'Мой ферзь… это объявление войны.', 'Bold. Very bold.'
    ]);
    if (endStatus === 'win') return pick([
      'Impossible... I AM LEVY RZMN.',
      'Ладно, забирай свои АК.',
      'she rises, she conquer',
      'You won? Screenshot this. Never again.',
      'Уважаю. На сегодня. Завтра я злее.'
    ]);
    if (endStatus === 'loss') return pick([
      'I am just a chill guy who can improve your chess game.',
      'Я просто чилл парень...',
      'Look into my eyes.',
      'ROOK. ROOK. ROOK.',
      'GG. Now go study openings.',
      'Мат. Как в туториале для первого курса.'
    ]);
    if (endStatus === 'draw') return pick([
      'Draw? Coward.', 'Ничья? Слабо.', 'Stalemate is not a personality.',
      'Ничья — это почти поражение.', 'We both disappointed today.'
    ]);
    if (isCheck) return pick([
      'Шах. Я тебя вижу.', 'Check. I see you.', 'Tick tock.',
      'Король дрожит.', 'Your king is sweating.', 'Шах. Не зевай.'
    ]);
    if (evalKey === 'blunder') return pick([
      'BLUNDER OF THE CENTURY.', 'Зевок века.', 'What is he doing?!',
      'Что он творит?', 'This is not chess, this is crime.', 'Удали этот ход из истории.'
    ]);
    if (evalKey === 'brilliant') return pick([
      '…Okay that was actually good.', 'Хм. Неплохо. Для смертного.',
      'Respect. Rare emotion.', 'Ого. Почти как я.'
    ]);
    return pick([
      'I am just a chill guy who can improve your chess game.',
      'Интересный ход... для студента.',
      'What is he doing?',
      'Что он творит?',
      'Never play f3. Unless you are me.',
      'Continue. I am watching.',
      'Levy chill? Never.',
      'ROOOOOK YOU MOOOOVED IT',
      'Play faster. I have content to film.',
      'Это не турнир. Но я всё равно злюсь.',
      'Hanging pieces taste like victory.',
      'Вишучие фигуры — мой завтрак.',
      'Theory ends. Chaos begins.',
      'Теория кончилась. Начинается веселье.',
      'Your position is a crime scene.',
      'Позиция как после сессии: больно.',
      'I calculated 12 moves. You calculated lunch.',
      'Я считал 12 ходов. Ты — обед в столовке.',
      'Interesting. Wrong, but interesting.',
      'Интересно. Неправильно, но интересно.',
      'Keep going. The blunder is near.',
      'Продолжай. Зевок уже близко.',
      'This is why we study tactics.',
      'Вот зачем учат тактику.',
      'I am not mad. Just disappointed. And mad.',
      'Я не злюсь. Просто разочарован. И злюсь.'
    ]);
  }

  // easy / normal — много RU + EN
  if (endStatus === 'win') return pick([
    'Победа! 🎉', 'Красава!', 'GG!', 'Мастер-класс!', 'Так держать!',
    'Nice win!', 'You cooked me.', 'Заслужил АК.', 'Чисто сыграно!'
  ]);
  if (endStatus === 'loss') return pick([
    'Мат. В другой раз.', 'В следующий раз повезёт.', 'GG.',
    'Не сдавайся — ещё партия!', 'Бывает. Реванш?', 'Tough one. Rematch?',
    'Учи мат в 2 — пригодится.'
  ]);
  if (endStatus === 'draw') return pick([
    'Ничья.', 'Draw.', 'Мирно разошлись.', 'Оба умные сегодня.', 'Split point.'
  ]);

  if (playerMove?.piece === 'r' && botMove?.captured === 'r') {
    return pick(['Ладью отдал… жирно.', 'THE ROOK!', 'Классика: висячая ладья.']);
  }
  if (botMove?.captured === 'q') return pick(['Ферзь мой!', 'Queen taken!', 'Ферзя снёс — осторожнее.']);
  if (playerMove?.captured === 'q') return pick(['Забрал ферзя! Жирно.', 'Queen grab!', 'Сильный удар.']);
  if (botMove?.captured === 'r') return pick(['Ладья!', 'Rook down.', 'Забрал ладью.']);
  if (playerMove?.captured === 'r') return pick(['Ладья у тебя.', 'You took the rook!', 'Хороший обмен?']);
  if (botMove?.captured) return pick([
    'Бот забрал фигуру.', 'Ой.', 'Аккуратнее.', 'Material!',
    'Съел. Не зевай.', 'Snack time for the bot.'
  ]);
  if (playerMove?.captured) return pick([
    'Взятие!', 'Забираешь материал.', 'Неплохо.', 'Nice capture!',
    'Материал в плюс.', 'Good trade?'
  ]);
  if (playerMove?.san && (playerMove.san.includes('O-O') || playerMove.san.includes('O-O-O'))) {
    return pick(['Рокировка — классика.', 'Castle time.', 'Король в домик.', 'Solid.']);
  }
  if (isCheck) return pick([
    'Шах!', 'Король под огнём.', 'Check!', 'Шах — не зевай!',
    'Pressure!', 'Королю жарко.'
  ]);
  if (evalKey === 'blunder') return pick([
    'Зевок…', 'Oops.', 'Тут можно было лучше.', 'That hung.',
    'Фигура висела!', 'Blunder alert.'
  ]);
  if (evalKey === 'brilliant' || evalKey === 'great') return pick([
    'Красиво!', 'Strong move!', 'Вот это ход!', 'Nice!',
    'Огонь 🔥', 'Так и надо.'
  ]);
  if (evalKey === 'mistake' || evalKey === 'inaccuracy') return pick([
    'Спорно…', 'Inaccurate.', 'Можно было точнее.', 'Hmm.',
    'Не лучший.', 'Questionable.'
  ]);

  return pick([
    'Ход сделан.', 'Продолжаем.', 'Ок.', 'Интересно…', 'Думаем дальше.',
    'Solid.', 'Alright.', 'Следующий ход.', 'Позиция живая.',
    'Развитие решает.', 'Development first.', 'Не торопись.',
    'Спокойно.', 'Keep calm.', 'Центр важен.', 'Control the center.',
    'Смотри на висячие.', 'Watch hanging pieces.', 'План важнее хода.',
    'Think plan, not move.', 'Ход-ход, как на паре.', 'Campus chess energy.',
    'Ещё не всё потеряно.', 'Still fighting.', 'Интересная борьба.',
    'Fighting chess!', 'Учишься — уже победа.', 'Learning = winning.',
    'Я тоже учусь… иногда.', 'Even bots learn.', 'Давай ещё ход.',
    'Your move was… okay.', 'Норм ход, продолжай.'
  ]);
}


const PIECE_VAL = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 20000 };

/** Оценка позиции с точки зрения ЧЁРНЫХ (бот) — чем выше, тем лучше боту */
function evaluateBoardForBlack(chess) {
  if (chess.isCheckmate()) {
    return chess.turn() === 'w' ? 100000 : -100000;
  }
  if (chess.isDraw() || chess.isStalemate() || chess.isThreefoldRepetition()) return 0;

  const board = chess.board();
  let score = 0;
  let whiteKing = null;
  let blackKing = null;
  let whitePieces = 0;
  let blackPieces = 0;

  // piece-square-ish center weights
  const center = [
    [0,0,0,0,0,0,0,0],
    [0,2,2,2,2,2,2,0],
    [0,2,4,6,6,4,2,0],
    [0,2,6,8,8,6,2,0],
    [0,2,6,8,8,6,2,0],
    [0,2,4,6,6,4,2,0],
    [0,2,2,2,2,2,2,0],
    [0,0,0,0,0,0,0,0]
  ];

  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      const p = board[r][c];
      if (!p) continue;
      const v = PIECE_VAL[p.type] || 0;
      const pst = center[r][c] * (p.type === 'p' ? 2 : p.type === 'n' || p.type === 'b' ? 3 : 1);
      if (p.color === 'b') {
        score += v + pst;
        blackPieces++;
        if (p.type === 'k') blackKing = { r, c };
      } else {
        score -= v + pst;
        whitePieces++;
        if (p.type === 'k') whiteKing = { r, c };
      }
    }
  }

  const moves = chess.moves().length;
  if (chess.turn() === 'b') score += moves * 3;
  else score -= moves * 3;

  if (chess.isCheck()) {
    if (chess.turn() === 'w') score += 55;
    else score -= 55;
  }

  if (whitePieces <= 3 || blackPieces + whitePieces <= 10) {
    if (whiteKing && blackKing) {
      const dist = Math.abs(whiteKing.r - blackKing.r) + Math.abs(whiteKing.c - blackKing.c);
      score += (14 - dist) * 14;
      const edge = Math.min(whiteKing.r, 7 - whiteKing.r, whiteKing.c, 7 - whiteKing.c);
      score += (3 - edge) * 22;
    }
  }

  return score;
}

function minimaxBlack(chess, depth, alpha, beta, maximizingBlack) {
  if (depth === 0 || chess.isGameOver()) {
    return evaluateBoardForBlack(chess);
  }
  const moves = chess.moves({ verbose: true });
  if (!moves.length) return evaluateBoardForBlack(chess);

  moves.sort((a, b) => {
    const sa = (a.captured ? 12 : 0) + (a.san.includes('+') ? 6 : 0) + (a.san.includes('#') ? 80 : 0) + (a.promotion ? 8 : 0);
    const sb = (b.captured ? 12 : 0) + (b.san.includes('+') ? 6 : 0) + (b.san.includes('#') ? 80 : 0) + (b.promotion ? 8 : 0);
    return sb - sa;
  });

  if (maximizingBlack) {
    let best = -Infinity;
    for (const m of moves) {
      chess.move(m);
      const val = minimaxBlack(chess, depth - 1, alpha, beta, false);
      chess.undo();
      if (val > best) best = val;
      if (val > alpha) alpha = val;
      if (beta <= alpha) break;
    }
    return best;
  } else {
    let best = Infinity;
    for (const m of moves) {
      chess.move(m);
      const val = minimaxBlack(chess, depth - 1, alpha, beta, true);
      chess.undo();
      if (val < best) best = val;
      if (val < beta) beta = val;
      if (beta <= alpha) break;
    }
    return best;
  }
}

/** Elo из админки → глубина поиска и шум */
function eloToSearchParams(elo) {
  elo = Number(elo) || 1200;
  if (elo < 700) return { depth: 1, noise: 120, topN: 6 };
  if (elo < 900) return { depth: 1, noise: 80, topN: 5 };
  if (elo < 1100) return { depth: 1, noise: 45, topN: 4 };
  if (elo < 1300) return { depth: 2, noise: 30, topN: 3 };
  if (elo < 1500) return { depth: 2, noise: 18, topN: 2 };
  if (elo < 1700) return { depth: 3, noise: 12, topN: 2 };
  if (elo < 1900) return { depth: 3, noise: 6, topN: 1 };
  if (elo < 2200) return { depth: 3, noise: 3, topN: 1 };
  if (elo < 2500) return { depth: 4, noise: 2, topN: 1 };
  return { depth: 4, noise: 0, topN: 1 };
}

function eloToMovetime(elo) {
  elo = Number(elo) || 1500;
  if (elo < 1200) return 200;
  if (elo < 1600) return 400;
  if (elo < 2000) return 700;
  if (elo < 2400) return 1000;
  if (elo < 2800) return 1400;
  return 1800;
}

/**
 * Ход бота. Elo реально влияет на силу (minimax depth + шум).
 * hard на клиенте — Stockfish; здесь fallback / easy / normal.
 */
function chessBotMove(chess, difficulty = 'normal', elo = null) {
  const moves = chess.moves({ verbose: true });
  if (!moves.length) return null;

  // мгновенный мат всегда
  for (const m of moves) {
    if (m.san && m.san.includes('#')) return m;
  }

  const diff = String(difficulty || 'normal');
  // дефолтный elo по сложности если не передали
  if (elo == null) {
    elo = diff === 'easy' ? 800 : diff === 'hard' ? 2500 : 1400;
  }
  elo = Number(elo) || 1200;
  const { depth, noise, topN } = eloToSearchParams(elo);

  // очень слабый: почти random с лёгким bias
  if (depth <= 1 && noise >= 70) {
    const scored = moves.map(m => {
      let sc = Math.random() * noise;
      if (m.captured) sc += 8 + ({ p:1,n:3,b:3,r:5,q:9 }[m.captured] || 2);
      if (m.san && m.san.includes('+')) sc += 4;
      if (m.promotion) sc += 6;
      return { m, sc };
    });
    scored.sort((a, b) => b.sc - a.sc);
    const pool = scored.slice(0, Math.min(topN + 2, scored.length));
    return pool[Math.floor(Math.random() * pool.length)].m;
  }

  // minimax по Elo
  let pieceCount = 0;
  try { pieceCount = chess.board().flat().filter(Boolean).length; } catch (_) { pieceCount = 20; }
  let useDepth = depth;
  if (pieceCount <= 10 && useDepth < 4) useDepth += 1;
  if (pieceCount <= 6) useDepth = Math.min(4, useDepth + 1);

  const ordered = moves.slice().sort((a, b) => {
    const sa = (a.san.includes('#') ? 100 : 0) + (a.captured ? 12 : 0) + (a.san.includes('+') ? 6 : 0) + (a.promotion ? 5 : 0);
    const sb = (b.san.includes('#') ? 100 : 0) + (b.captured ? 12 : 0) + (b.san.includes('+') ? 6 : 0) + (b.promotion ? 5 : 0);
    return sb - sa;
  });

  const scored = [];
  for (const m of ordered) {
    chess.move(m);
    let score = minimaxBlack(chess, useDepth - 1, -Infinity, Infinity, false);
    chess.undo();
    if (noise > 0) score += (Math.random() - 0.5) * 2 * noise;
    scored.push({ m, score });
  }
  scored.sort((a, b) => b.score - a.score);
  const pool = scored.slice(0, Math.min(topN, scored.length));
  return pool[Math.floor(Math.random() * pool.length)].m;
}

async function finishChessIfNeeded(gameId, chess, userId) {
  if (!chess.isGameOver()) return { status: 'active', reward: 0 };
  const row = await db.get('SELECT * FROM chess_games WHERE id = ?', gameId);
  const diff = (row && row.difficulty) || 'normal';
  const mode = (row && row.mode) || 'bot';
  const metaR = await getChessDiff(diff);
  const rewardAmt = mode === 'pvp' ? 0 : (metaR.reward || 5);

  let winnerColor = null; // 'w' | 'b' | null draw
  let statusStore = 'draw';
  if (chess.isCheckmate()) {
    // side to move is mated
    winnerColor = chess.turn() === 'w' ? 'b' : 'w';
    statusStore = 'finished';
  } else {
    statusStore = 'draw';
  }

  // relative status for this userId
  let status = 'draw';
  let winner = null;
  if (winnerColor) {
    const isWhite = String(row.user_id) === String(userId);
    const isBlack = row.black_user_id && String(row.black_user_id) === String(userId);
    if (mode === 'bot') {
      // player always white
      status = winnerColor === 'w' ? 'win' : 'loss';
      winner = winnerColor === 'w' ? 'player' : 'bot';
    } else {
      if (isWhite) status = winnerColor === 'w' ? 'win' : 'loss';
      else if (isBlack) status = winnerColor === 'b' ? 'win' : 'loss';
      winner = winnerColor === 'w' ? 'white' : 'black';
    }
  }

  let reward = 0;
  if (status === 'win' && mode === 'bot' && row && !row.reward_given) {
    const winsToday = (await db.get(
      `SELECT COUNT(*) as c FROM chess_games
       WHERE user_id = ? AND status = 'win' AND reward_given = 1
         AND date(created_at) = date('now')`,
      userId
    ))?.c || 0;
    if (winsToday < 5 && rewardAmt > 0) {
      await addCoins(userId, rewardAmt, 'chess_win:' + diff);
      reward = rewardAmt;
      await db.run(
        `UPDATE chess_games SET status = ?, winner = ?, reward_given = 1, fen = ?, updated_at = datetime('now') WHERE id = ?`,
        status, winner, chess.fen(), gameId
      );
      return { status, winner, reward, difficulty: diff, winnerColor };
    }
  }
  await db.run(
    `UPDATE chess_games SET status = ?, winner = ?, fen = ?, updated_at = datetime('now') WHERE id = ?`,
    status === 'active' ? statusStore : status, winner, chess.fen(), gameId
  );
  return { status, winner, reward: 0, difficulty: diff, winnerColor };
}

app.get('/api/miniapp/games', requireMiniappAuth, async (req, res) => {
  try {
    await ensureChessTables();
    const userId = String(req.authUserId);
    const winsToday = (await db.get(
      `SELECT COUNT(*) as c FROM chess_games WHERE user_id = ? AND status = 'win' AND reward_given = 1 AND date(created_at) = date('now')`,
      userId
    ))?.c || 0;
    res.json({
      games: [
        { id: 'wheel', title: 'Колесо фортуны', desc: 'Ежедневный бонус и призы', badge: 'удача' },
        { id: 'chess', title: 'Шахматы', desc: 'Против бота · награда за победу', badge: winsToday >= 5 ? 'лимит наград' : `наград сегодня ${winsToday}/5` },
      ]
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/chess/start', requireMiniappAuth, async (req, res) => {
  try {
    await ensureChessTables();
    const userId = String(req.authUserId);
    let difficulty = String(req.body?.difficulty || 'normal').toLowerCase();
    if (!CHESS_DIFFICULTY[difficulty]) difficulty = 'normal';

    await db.run(`UPDATE chess_games SET status = 'aborted', updated_at = datetime('now') WHERE user_id = ? AND status = 'active'`, userId);
    const chess = new Chess();
    const r = await db.run(
      `INSERT INTO chess_games (user_id, fen, status, difficulty, created_at, updated_at)
       VALUES (?, ?, 'active', ?, datetime('now'), datetime('now'))`,
      userId, chess.fen(), difficulty
    );
    res.json({
      ok: true,
      gameId: r.lastID,
      fen: chess.fen(),
      turn: 'w',
      playerColor: 'w',
      status: 'active',
      difficulty,
      reward: CHESS_DIFFICULTY[difficulty].reward,
      label: CHESS_DIFFICULTY[difficulty].label,
      elo: CHESS_DIFFICULTY[difficulty].elo,
      botName: CHESS_DIFFICULTY[difficulty].botName,
      avatar: CHESS_DIFFICULTY[difficulty].avatar
    });
  } catch (e) {
    console.error('chess start', e);
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/miniapp/chess/active', requireMiniappAuth, async (req, res) => {
  try {
    await ensureChessTables();
    const userId = String(req.authUserId);
    let g = await db.get(
      `SELECT * FROM chess_games WHERE status IN ('active','waiting') AND (user_id = ? OR black_user_id = ?) ORDER BY id DESC LIMIT 1`,
      userId, userId
    );
    if (!g) return res.json({ active: false });
    let difficulty = String(g.difficulty || 'normal').toLowerCase();
    const map = await getChessDifficultyMap();
    if (!map[difficulty]) difficulty = 'normal';
    const meta = map[difficulty] || CHESS_DIFFICULTY_FALLBACK.normal;
    const mode = g.mode || 'bot';
    let playerColor = 'w';
    if (mode === 'pvp' && String(g.black_user_id) === String(userId)) playerColor = 'b';
    let turn = 'w';
    try { turn = new Chess(g.fen).turn(); } catch (_) {}
    const waitingOpponent = mode === 'pvp' && !g.black_user_id;
    let opponent = null;
    let botName = meta.botName;
    let avatar = meta.avatar;
    if (mode === 'pvp') {
      const oppId = playerColor === 'w' ? g.black_user_id : g.user_id;
      opponent = waitingOpponent ? null : await getChessUserPublic(oppId);
      botName = waitingOpponent ? 'Ожидание соперника…' : (opponent?.name || 'Соперник');
      avatar = waitingOpponent ? '/chess-bots/normal.png' : (opponent?.avatar || '/chess-bots/normal.png');
    }
    res.json({
      active: true,
      gameId: g.id,
      fen: g.fen,
      status: g.status,
      playerColor,
      mode,
      inviteCode: g.invite_code || null,
      whiteId: g.user_id,
      blackId: g.black_user_id || null,
      waitingOpponent: !!waitingOpponent,
      difficulty,
      reward: mode === 'bot' ? meta.reward : 0,
      label: mode === 'pvp' ? 'PvP' : meta.label,
      elo: mode === 'pvp' ? null : meta.elo,
      botName,
      avatar,
      opponent,
      turn
    });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


// ===== Chess bot config (admin) =====

// ===== Admin polls + chess theme =====
app.get('/api/admin/polls', checkAdminPass, async (req, res) => {
  try {
    const rows = await db.all(`SELECT * FROM polls ORDER BY id DESC LIMIT 50`);
    res.json(rows.map(r => {
      let options = [];
      try { options = JSON.parse(r.options); } catch {}
      return { ...r, options };
    }));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/polls', checkAdminPass, async (req, res) => {
  try {
    const question = String(req.body?.question || '').trim().slice(0, 200);
    let options = req.body?.options;
    if (typeof options === 'string') {
      options = options.split('\n').map(s => s.trim()).filter(Boolean);
    }
    if (!Array.isArray(options)) options = [];
    options = options.map(o => String(o).slice(0, 80)).filter(Boolean).slice(0, 6);
    if (!question || options.length < 2) return res.status(400).json({ error: 'Нужен вопрос и ≥2 варианта' });
    const active = req.body?.active === false ? 0 : 1;
    if (active) await db.run(`UPDATE polls SET active = 0 WHERE active = 1`);
    const day = new Date().toISOString().slice(0, 10);
    const r = await db.run(
      `INSERT INTO polls (question, options, active, day_key) VALUES (?, ?, ?, ?)`,
      question, JSON.stringify(options), active, day
    );
    res.json({ ok: true, id: r.lastID });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/polls/:id/active', checkAdminPass, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    await db.run(`UPDATE polls SET active = 0`);
    await db.run(`UPDATE polls SET active = 1 WHERE id = ?`, id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


app.get('/api/admin/chess-stats', checkAdminPass, async (req, res) => {
  try {
    const total = (await db.get(`SELECT COUNT(*) as c FROM chess_games`))?.c || 0;
    const byStatus = await db.all(`SELECT status, COUNT(*) as c FROM chess_games GROUP BY status`);
    const byMode = await db.all(`SELECT COALESCE(mode,'bot') as mode, COUNT(*) as c FROM chess_games GROUP BY mode`);
    const byDiff = await db.all(`SELECT COALESCE(difficulty,'normal') as difficulty, COUNT(*) as c FROM chess_games GROUP BY difficulty`);

    const topWins = await db.all(`
      SELECT user_id, COUNT(*) as wins
      FROM chess_games
      WHERE status = 'win' OR (winner IS NOT NULL AND winner = user_id)
      GROUP BY user_id
      ORDER BY wins DESC
      LIMIT 20
    `);
    const topGames = await db.all(`
      SELECT user_id, COUNT(*) as games
      FROM chess_games
      WHERE status NOT IN ('aborted','waiting')
      GROUP BY user_id
      ORDER BY games DESC
      LIMIT 20
    `);
    const topPvp = await db.all(`
      SELECT user_id, COUNT(*) as games
      FROM chess_games
      WHERE mode = 'pvp' AND status NOT IN ('aborted','waiting')
      GROUP BY user_id
      ORDER BY games DESC
      LIMIT 15
    `);

    async function enrich(rows) {
      const out = [];
      for (const r of rows || []) {
        const u = await db.get(
          `SELECT full_name, nickname, name, group_name FROM users WHERE user_id = ?`,
          r.user_id
        ).catch(() => null);
        out.push({
          ...r,
          name: u?.nickname || u?.full_name || u?.name || ('ID ' + r.user_id),
          group_name: u?.group_name || null
        });
      }
      return out;
    }

    const recent = await db.all(`
      SELECT id, user_id, black_user_id, status, winner, difficulty, mode, reward_given,
             created_at, updated_at
      FROM chess_games
      ORDER BY id DESC
      LIMIT 40
    `);
    const recentOut = [];
    for (const g of recent || []) {
      const w = await db.get(`SELECT nickname, full_name, name FROM users WHERE user_id = ?`, g.user_id).catch(() => null);
      let b = null;
      if (g.black_user_id) {
        b = await db.get(`SELECT nickname, full_name, name FROM users WHERE user_id = ?`, g.black_user_id).catch(() => null);
      }
      recentOut.push({
        ...g,
        white_name: w?.nickname || w?.full_name || w?.name || g.user_id,
        black_name: g.mode === 'pvp'
          ? (b?.nickname || b?.full_name || b?.name || g.black_user_id || '—')
          : ('Бот ' + (g.difficulty || 'normal'))
      });
    }

    res.json({
      total,
      byStatus,
      byMode,
      byDiff,
      topWins: await enrich(topWins),
      topGames: await enrich(topGames),
      topPvp: await enrich(topPvp),
      recent: recentOut
    });
  } catch (e) {
    console.error('chess-stats', e);
    res.status(500).json({ error: e.message });
  }
});


app.get('/api/admin/chess-theme', checkAdminPass, async (req, res) => {
  try {
    const row = await db.get(`SELECT value FROM app_kv WHERE key = 'chess_theme'`).catch(() => null);
    let theme = { board: 'classic', pieces: 'classic' };
    if (row?.value) try { theme = JSON.parse(row.value); } catch {}
    res.json(theme);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/chess-theme', checkAdminPass, async (req, res) => {
  try {
    await db.exec(`CREATE TABLE IF NOT EXISTS app_kv (key TEXT PRIMARY KEY, value TEXT)`);
    const board = String(req.body?.board || 'classic').slice(0, 32);
    const pieces = String(req.body?.pieces || 'classic').slice(0, 32);
    const theme = { board, pieces };
    await db.run(
      `INSERT INTO app_kv (key, value) VALUES ('chess_theme', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      JSON.stringify(theme)
    );
    res.json({ ok: true, theme });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/miniapp/chess-theme', async (req, res) => {
  try {
    await db.exec(`CREATE TABLE IF NOT EXISTS app_kv (key TEXT PRIMARY KEY, value TEXT)`);
    const row = await db.get(`SELECT value FROM app_kv WHERE key = 'chess_theme'`).catch(() => null);
    let theme = { board: 'classic', pieces: 'classic' };
    if (row?.value) try { theme = JSON.parse(row.value); } catch {}
    // сезон только если явно auto/season
    if (theme.board === 'auto' || theme.board === 'season') {
      const m = new Date().getMonth();
      theme.board = (m === 11 || m === 0 || m === 1) ? 'winter' : 'classic';
    }
    res.json(theme);
  } catch (e) { res.json({ board: 'classic', pieces: 'classic' }); }
});

app.get('/api/admin/chess-bots', checkAdminPass, async (req, res) => {
  try {
    const map = await getChessDifficultyMap();
    res.json({ bots: Object.entries(map).map(([id, v]) => ({ id, ...v })) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/admin/chess-bots', checkAdminPass, async (req, res) => {
  try {
    await ensureChessTables();
    const id = String(req.body?.id || '').toLowerCase();
    if (!['easy', 'normal', 'hard'].includes(id)) return res.status(400).json({ error: 'id: easy|normal|hard' });
    const elo = Math.max(100, Math.min(3500, parseInt(req.body?.elo, 10) || 1000));
    const reward = Math.max(0, Math.min(500, parseInt(req.body?.reward, 10) || 0));
    const bot_name = String(req.body?.botName || req.body?.bot_name || id).slice(0, 40);
    const label = String(req.body?.label || id).slice(0, 40);
    const avatar = String(req.body?.avatar || ('/chess-bots/' + id + '.png')).slice(0, 200);
    const movetime_ms = Math.max(20, Math.min(5000, parseInt(req.body?.movetime_ms, 10) || 300));
    await db.run(
      `INSERT INTO chess_bot_config (id, label, elo, reward, bot_name, avatar, movetime_ms, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         label=excluded.label, elo=excluded.elo, reward=excluded.reward,
         bot_name=excluded.bot_name, avatar=excluded.avatar, movetime_ms=excluded.movetime_ms,
         updated_at=datetime('now')`,
      id, label, elo, reward, bot_name, avatar, movetime_ms
    );
    res.json({ ok: true, bot: await getChessDiff(id) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

function makeInviteCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (let i = 0; i < 6; i++) s += chars[Math.floor(Math.random() * chars.length)];
  return s;
}

// PvP: создать комнату (белые)

app.get('/api/miniapp/chess/bots', requireMiniappAuth, async (req, res) => {
  try {
    const map = await getChessDifficultyMap();
    res.json({ bots: Object.entries(map).map(([id, v]) => ({ id, label: v.label, elo: v.elo, reward: v.reward, botName: v.botName, avatar: v.avatar })) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/chess/pvp/create', requireMiniappAuth, async (req, res) => {
  try {
    await ensureChessTables();
    const userId = String(req.authUserId);
    await db.run(
      `UPDATE chess_games SET status = 'aborted', updated_at = datetime('now')
       WHERE status IN ('active','waiting') AND (user_id = ? OR black_user_id = ?)`,
      userId, userId
    );
    const chess = new Chess();
    let code = makeInviteCode();
    for (let i = 0; i < 5; i++) {
      const exists = await db.get(`SELECT id FROM chess_games WHERE invite_code = ? AND status = 'active'`, code);
      if (!exists) break;
      code = makeInviteCode();
    }
    const r = await db.run(
      `INSERT INTO chess_games (user_id, fen, status, difficulty, mode, invite_code, created_at, updated_at)
       VALUES (?, ?, 'waiting', 'pvp', 'pvp', ?, datetime('now'), datetime('now'))`,
      userId, chess.fen(), code
    );
    const me = await getChessUserPublic(userId);
    res.json({
      ok: true,
      gameId: r.lastID,
      fen: chess.fen(),
      mode: 'pvp',
      inviteCode: code,
      playerColor: 'w',
      status: 'waiting',
      waitingOpponent: true,
      botName: 'Ожидание соперника…',
      avatar: '/chess-bots/normal.png',
      me
    });
  } catch (e) {
    console.error('pvp create', e);
    res.status(500).json({ error: e.message });
  }
});

// PvP: войти по коду (чёрные)
app.post('/api/miniapp/chess/pvp/join', requireMiniappAuth, async (req, res) => {
  try {
    await ensureChessTables();
    const userId = String(req.authUserId);
    const code = String(req.body?.code || '').trim().toUpperCase();
    if (!code) return res.status(400).json({ error: 'Введите код' });
    const g = await db.get(
      `SELECT * FROM chess_games WHERE invite_code = ? AND mode = 'pvp'
         AND status IN ('waiting', 'active')
       ORDER BY id DESC LIMIT 1`,
      code
    );
    if (!g) return res.status(404).json({ error: 'Комната не найдена' });
    if (String(g.user_id) === userId) return res.status(400).json({ error: 'Это твоя комната' });
    if (g.black_user_id && String(g.black_user_id) !== userId) {
      return res.status(400).json({ error: 'Уже занято' });
    }
    // abort other games of joiner
    await db.run(
      `UPDATE chess_games SET status = 'aborted', updated_at = datetime('now')
       WHERE id != ? AND status IN ('active','waiting') AND (user_id = ? OR black_user_id = ?)`,
      g.id, userId, userId
    );
    await db.run(
      `UPDATE chess_games SET black_user_id = ?, status = 'active', updated_at = datetime('now') WHERE id = ?`,
      userId, g.id
    );
    const white = await getChessUserPublic(g.user_id);
    const black = await getChessUserPublic(userId);
    res.json({
      ok: true,
      gameId: g.id,
      fen: g.fen,
      mode: 'pvp',
      inviteCode: code,
      playerColor: 'b',
      status: 'active',
      waitingOpponent: false,
      turn: 'w',
      botName: white?.name || 'Соперник',
      avatar: white?.avatar || '/chess-bots/normal.png',
      opponent: white,
      me: black
    });
  } catch (e) {
    console.error('pvp join', e);
    res.status(500).json({ error: e.message });
  }
});


app.post('/api/miniapp/chess/move', requireMiniappAuth, async (req, res) => {
  try {
    await ensureChessTables();
    const userId = String(req.authUserId);
    const gameId = parseInt(req.body?.gameId, 10);
    const from = String(req.body?.from || '').toLowerCase();
    const to = String(req.body?.to || '').toLowerCase();
    const promotion = req.body?.promotion || 'q';
    if (!gameId || !from || !to) return res.status(400).json({ error: 'bad_move' });

    const g = await db.get(
      `SELECT * FROM chess_games WHERE id = ? AND (user_id = ? OR black_user_id = ?)`,
      gameId, userId, userId
    );
    if (!g || (g.status !== 'active' && g.status !== 'waiting')) {
      return res.status(400).json({ error: 'no_active_game' });
    }

    const chess = new Chess(g.fen);
    const mode = g.mode || 'bot';
    const isWhite = String(g.user_id) === String(userId);
    const isBlack = g.black_user_id && String(g.black_user_id) === String(userId);
    if (mode === 'pvp') {
      if (!isWhite && !isBlack) return res.status(403).json({ error: 'not_in_game' });
      if (g.status === 'waiting' || !g.black_user_id) {
        return res.status(400).json({ error: 'waiting_opponent', message: 'Ждём соперника — ходить нельзя' });
      }
      const need = chess.turn();
      if (need === 'w' && !isWhite) return res.status(400).json({ error: 'not_your_turn', message: 'Сейчас ход белых' });
      if (need === 'b' && !isBlack) return res.status(400).json({ error: 'not_your_turn', message: 'Сейчас ход чёрных' });
    } else {
      if (g.status !== 'active') return res.status(400).json({ error: 'no_active_game' });
      if (chess.turn() !== 'w') return res.status(400).json({ error: 'not_your_turn' });
    }

    let move = null;
    try {
      move = chess.move({ from, to, promotion: promotion || 'q' });
    } catch (_) {
      move = null;
    }
    if (!move) {
      const legal = chess.moves({ verbose: true }).some(m => m.from === from && m.to === to);
      if (legal) {
        try { move = chess.move({ from, to, promotion: promotion || 'q' }); } catch (_) {}
      }
    }
    if (!move) return res.status(400).json({ error: 'illegal' });

    // оценка после хода (мат/шах/взятие)
    let moveEval = evaluatePlayerMove(chess, move);

    let botMove = null;
    const fenBeforeBot = chess.fen();
    let end = await finishChessIfNeeded(gameId, chess, userId);
    const diff = String(g.difficulty || 'normal');
    const botMeta = await getChessDiff(diff);
    const botElo = botMeta.elo || 1400;
    const clientBotFrom = String(req.body?.botFrom || '').toLowerCase();
    const clientBotTo = String(req.body?.botTo || '').toLowerCase();
    const clientBotPromo = req.body?.botPromotion || 'q';

    if (end.status === 'active' && mode === 'bot') {
      if (diff === 'hard') {
        // Hard: ход бота считает Stockfish на клиенте
        if (clientBotFrom && clientBotTo) {
          try {
            botMove = chess.move({ from: clientBotFrom, to: clientBotTo, promotion: clientBotPromo || 'q' });
          } catch (_) { botMove = null; }
          if (!botMove) {
            // нелегальный клиентский ход — серверный fallback
            const bm = chessBotMove(chess, 'hard', botElo);
            if (bm) {
              try { botMove = chess.move({ from: bm.from, to: bm.to, promotion: bm.promotion || 'q' }); } catch (_) {}
            }
          }
          end = await finishChessIfNeeded(gameId, chess, userId);
        } else {
          // клиент ещё считает — сохраняем позицию после хода игрока
          await db.run(
            `UPDATE chess_games SET fen = ?, updated_at = datetime('now') WHERE id = ?`,
            chess.fen(), gameId
          );
          const pMoveEarly = {
            from: move.from, to: move.to, san: move.san, piece: move.piece,
            color: move.color, promotion: move.promotion || null,
            captured: move.captured || null, flags: move.flags || null
          };
          return res.json({
            ok: true,
            needClientBot: true,
            fen: chess.fen(),
            fenBeforeBot: chess.fen(),
            playerMove: pMoveEarly,
            botMove: null,
            status: 'active',
            winner: null,
            reward: 0,
            isCheck: chess.isCheck(),
            turn: chess.turn(),
            difficulty: 'hard',
            commentary: 'I am calculating your doom…',
            moveEval: moveEval || null,
            laserFinale: false
          });
        }
      } else {
        // easy / normal — сервер
        const bm = chessBotMove(chess, diff, botElo);
        if (bm) {
          try {
            botMove = chess.move({ from: bm.from, to: bm.to, promotion: bm.promotion || 'q' });
          } catch (_) {
            try { botMove = chess.move(bm.san); } catch (e2) { botMove = null; }
          }
        }
        end = await finishChessIfNeeded(gameId, chess, userId);
      }
    }

    if (end.status === 'active') {
      await db.run(
        `UPDATE chess_games SET fen = ?, updated_at = datetime('now') WHERE id = ?`,
        chess.fen(), gameId
      );
    }

    const pMove = move ? {
      from: move.from, to: move.to, san: move.san, piece: move.piece,
      color: move.color, promotion: move.promotion || null,
      captured: move.captured || null, flags: move.flags || null
    } : null;
    const bMove = botMove ? {
      from: botMove.from, to: botMove.to, san: botMove.san, piece: botMove.piece,
      color: botMove.color, promotion: botMove.promotion || null,
      captured: botMove.captured || null, flags: botMove.flags || null
    } : null;
    // если повесил ладью и бот взял — это blunder
    if (pMove?.piece === 'r' && bMove?.captured === 'r') {
      moveEval = { key: 'blunder', symbol: '??', label: 'Зевок', color: '#fff', bg: '#ca3431' };
    } else if (bMove?.captured && ['q','r'].includes(bMove.captured) && pMove && !pMove.captured) {
      moveEval = { key: 'mistake', symbol: '?', label: 'Ошибка', color: '#fff', bg: '#e6912c' };
    } else if (bMove?.captured === 'n' || bMove?.captured === 'b') {
      if (!pMove?.captured && moveEval?.key === 'book') {
        moveEval = { key: 'inaccuracy', symbol: '?!', label: 'Неточность', color: '#111', bg: '#f0c04a' };
      }
    }
    // гарантируем symbol всегда
    if (moveEval && !moveEval.symbol) {
      const sym = { brilliant:'!!', great:'!', good:'!', book:'=', inaccuracy:'?!', mistake:'?', blunder:'??' };
      moveEval.symbol = sym[moveEval.key] || '=';
    }

    const line = chessCommentary({
      difficulty: g.difficulty || 'normal',
      playerMove: pMove,
      botMove: bMove,
      endStatus: end.status,
      isCheck: chess.isCheck(),
      moveEval
    });
    res.json({
      ok: true,
      fen: chess.fen(),
      fenBeforeBot,
      playerMove: pMove,
      botMove: bMove,
      status: end.status,
      winner: end.winner || null,
      reward: end.reward || 0,
      isCheck: chess.isCheck(),
      turn: chess.turn(),
      difficulty: g.difficulty || 'normal',
      commentary: line,
      moveEval: moveEval || null,
      laserFinale: (mode === 'bot' && g.difficulty === 'hard' && (end.status === 'win' || end.status === 'loss' || end.status === 'draw')),
      mode,
      playerColor: String(g.user_id) === String(userId) ? 'w' : 'b',
      waitingOpponent: false
    });
  } catch (e) {
    console.error('chess move', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/chess/resign', requireMiniappAuth, async (req, res) => {
  try {
    const userId = String(req.authUserId);
    const gameId = parseInt(req.body?.gameId, 10);
    await db.run(
      `UPDATE chess_games SET status = 'loss', winner = 'bot', updated_at = datetime('now')
       WHERE id = ? AND user_id = ? AND status = 'active'`,
      gameId, userId
    );
    res.json({ ok: true, status: 'loss', reward: 0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


app.get('/api/miniapp/chat', requireMiniappAuth, async (req, res) => {
  try {
    await ensureChatTable();
    const userId = String(req.authUserId);
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    const before = parseInt(req.query.before, 10);
    // На модерации — только свои; чужие needs_mod не показываем
    let rows;
    if (before && Number.isFinite(before)) {
      rows = await db.all(
        `SELECT id, user_id, text, needs_mod, flagged_reason, reply_to_id, created_at
         FROM chat_messages
         WHERE deleted = 0 AND id < ?
           AND (needs_mod = 0 OR user_id = ?)
         ORDER BY id DESC LIMIT ?`,
        before, userId, limit
      );
    } else {
      rows = await db.all(
        `SELECT id, user_id, text, needs_mod, flagged_reason, reply_to_id, created_at
         FROM chat_messages
         WHERE deleted = 0
           AND (needs_mod = 0 OR user_id = ?)
         ORDER BY id DESC LIMIT ?`,
        userId, limit
      );
    }
    rows.reverse();
    const messages = await enrichChatUsers(rows);
    res.json({ messages });
  } catch (e) {
    console.error('chat list', e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/chat', requireMiniappAuth, async (req, res) => {
  try {
    await ensureChatTable();
    const userId = String(req.authUserId);
    const raw = String(req.body?.text || req.body?.message || '');
    const hostile = chatLooksHostile(raw);
    let text = sanitizeChatText(raw);
    if (!text || text.length < 1) {
      return res.status(400).json({
        error: hostile.length ? 'Сообщение отклонено защитой' : 'Пустое сообщение'
      });
    }
    if (text.length > 500) return res.status(400).json({ error: 'Максимум 500 символов' });

    const now = Date.now();
    const last = _chatLast.get(userId) || 0;
    if (now - last < CHAT_RATE_MS) {
      const wait = Math.ceil((CHAT_RATE_MS - (now - last)) / 1000);
      return res.status(429).json({ error: 'rate', message: `Подождите ${wait} сек.`, wait });
    }

    // double-check from DB
    const lastRow = await db.get(
      `SELECT created_at FROM chat_messages WHERE user_id = ? AND deleted = 0 ORDER BY id DESC LIMIT 1`,
      userId
    );
    if (lastRow?.created_at) {
      const ts = Date.parse(String(lastRow.created_at).replace(' ', 'T') + 'Z');
      if (Number.isFinite(ts) && now - ts < CHAT_RATE_MS) {
        return res.status(429).json({ error: 'rate', message: 'Подождите 5 секунд', wait: 5 });
      }
    }

    const reasons = chatFlagText(text);
    const needsMod = reasons.length ? 1 : 0;
    const flagged = reasons.length ? reasons.join(',') : null;

    let replyToId = parseInt(req.body?.reply_to_id, 10);
    if (!Number.isFinite(replyToId)) replyToId = null;
    let replyParent = null;
    if (replyToId) {
      replyParent = await db.get(
        `SELECT id, user_id, text, deleted FROM chat_messages WHERE id = ?`,
        replyToId
      );
      if (!replyParent || replyParent.deleted) replyToId = null;
    }

    const r = await db.run(
      `INSERT INTO chat_messages (user_id, text, needs_mod, flagged_reason, reply_to_id, created_at)
       VALUES (?, ?, ?, ?, ?, datetime('now'))`,
      userId, text, needsMod, flagged, replyToId
    );
    _chatLast.set(userId, now);

    if (replyToId && replyParent && String(replyParent.user_id) !== String(userId)) {
      await db.run(
        `INSERT INTO chat_notifications (user_id, message_id, kind, read, created_at)
         VALUES (?, ?, 'reply', 0, datetime('now'))`,
        String(replyParent.user_id), r.lastID
      );
    }

    const row = await db.get(
      `SELECT id, user_id, text, needs_mod, flagged_reason, reply_to_id, created_at FROM chat_messages WHERE id = ?`,
      r.lastID
    );
    const [msg] = await enrichChatUsers([row]);
    res.json({ ok: true, message: msg, flagged: needsMod === 1 });
  } catch (e) {
    console.error('chat post', e);
    res.status(500).json({ error: e.message });
  }
});

// Админ-модерация чата (пароль деканата)
app.get('/api/reports/chat-mod', checkAdminPass, async (req, res) => {
  try {
    await ensureChatTable();
    const mode = String(req.query.mode || 'all');
    const limit = Math.min(parseInt(req.query.limit, 10) || 150, 300);
    let rows;
    if (mode === 'flagged' || mode === 'mod') {
      // только на модерации
      rows = await db.all(
        `SELECT id, user_id, text, needs_mod, flagged_reason, deleted, delete_reason, reply_to_id, created_at
         FROM chat_messages
         WHERE needs_mod = 1 AND deleted = 0
         ORDER BY id DESC LIMIT ?`,
        limit
      );
    } else if (mode === 'deleted') {
      rows = await db.all(
        `SELECT id, user_id, text, needs_mod, flagged_reason, deleted, delete_reason, reply_to_id, created_at
         FROM chat_messages
         WHERE deleted = 1
         ORDER BY id DESC LIMIT ?`,
        limit
      );
    } else if (mode === 'active' || mode === 'live') {
      // только неудалённые (в чате)
      rows = await db.all(
        `SELECT id, user_id, text, needs_mod, flagged_reason, deleted, delete_reason, reply_to_id, created_at
         FROM chat_messages
         WHERE deleted = 0
         ORDER BY id DESC LIMIT ?`,
        limit
      );
    } else {
      // all — всё
      rows = await db.all(
        `SELECT id, user_id, text, needs_mod, flagged_reason, deleted, delete_reason, reply_to_id, created_at
         FROM chat_messages ORDER BY id DESC LIMIT ?`,
        limit
      );
    }
    const messages = await enrichChatUsers(rows);
    // enrichChatUsers drops deleted - reattach
    const byId = Object.fromEntries(rows.map(r => [r.id, r]));
    for (const m of messages) {
      const raw = byId[m.id];
      if (raw) {
        m.deleted = !!raw.deleted;
        m.needs_mod = !!raw.needs_mod;
        m.flagged_reason = raw.flagged_reason;
        m.created_at = formatMoscow(raw.created_at);
      }
    }
    res.json({ messages });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/reports/chat-mod/:id/delete', checkAdminPass, async (req, res) => {
  try {
    await ensureChatTable();
    const id = Number(req.params.id);
    const reason = String(req.body?.reason || '').trim().slice(0, 200);
    await db.run(
      `UPDATE chat_messages SET deleted = 1, deleted_by = 'admin', needs_mod = 0, delete_reason = ? WHERE id = ?`,
      reason || null, id
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/reports/chat-mod/:id/approve', checkAdminPass, async (req, res) => {
  try {
    const id = Number(req.params.id);
    await db.run(
      `UPDATE chat_messages SET needs_mod = 0, flagged_reason = NULL WHERE id = ?`,
      id
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});


app.get('/api/reports', checkAdminPass, async (req, res) => {
  try {
    const reports = await getAllScheduleReports();
    res.json(Array.isArray(reports) ? reports : []);
  } catch (err) {
    console.error('reports', err);
    res.status(500).json({ error: 'Ошибка получения жалоб' });
  }
});

app.post('/api/reports/:id/reply', checkAdminPass, async (req, res) => {
  const { id } = req.params;
  const { replyText } = req.body;
  
  if (!replyText) return res.status(400).json({ error: 'Текст ответа пуст' });

  try {
    const reports = await getAllScheduleReports();
    const report = reports.find(r => r.id === Number(id));
    if (!report) return res.status(404).json({ error: 'Жалоба не найдена' });

    if (report.user_id) {
      try {
        await bot.api.sendMessageToUser(
          report.user_id, 
          `📬 **Ответ на ваше сообщение об ошибке:**\n\n${replyText}`
        );
      } catch (e) {
        console.error('Не удалось отправить ответ пользователю:', e.message);
      }
    }

    await replyToScheduleReport(Number(id), replyText);
    res.json({ success: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Ошибка отправки ответа' });
  }
});

// ===== Страницы =====
app.get('/dean-window/:windowId', (req, res) => {
  const windowId = parseInt(req.params.windowId);
  if (windowId < 1 || windowId > 3) return res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
  res.sendFile(path.join(__dirname, 'public', 'dean-window.html'));
});

app.get('/queue-display', (req, res) => res.sendFile(path.join(__dirname, 'public', 'queue-display-all.html')));
app.get('/queue-editor', (req, res) => res.sendFile(path.join(__dirname, 'public', 'queue-editor.html')));
app.get('/booking', (req, res) => res.sendFile(path.join(__dirname, 'public', 'booking.html')));
app.get('/history', (req, res) => res.sendFile(path.join(__dirname, 'public', 'history.html')));

// ===== SANDBOX миниаппы (скрытый URL, не светим в боте) =====
function sendMiniappSandbox(req, res) {
  const candidates = [
    path.join(__dirname, 'public', 'miniapp.html'),
    path.join(__dirname, 'miniapp.html'),
    path.join(process.cwd(), 'public', 'miniapp.html'),
  ];
  let src = null;
  for (const p of candidates) {
    if (fs.existsSync(p)) { src = p; break; }
  }
  if (!src) return res.status(404).send('miniapp.html не найден');

  let html = fs.readFileSync(src, 'utf8');
  const banner = `
<style id="sandbox-banner-css">
  #ak-sandbox-bar{
    position:fixed;top:0;left:0;right:0;z-index:99999;
    background:linear-gradient(90deg,#7c3aed,#db2777);
    color:#fff;font:700 12px/1.2 system-ui,sans-serif;
    padding:8px 12px;text-align:center;
    box-shadow:0 4px 20px rgba(0,0,0,.35);
  }
  #ak-sandbox-bar code{background:rgba(0,0,0,.25);padding:2px 6px;border-radius:4px}
  body.ak-sandbox{padding-top:36px !important}
</style>
<div id="ak-sandbox-bar">🧪 SANDBOX миниаппы · не для студентов · <code>/sandbox</code></div>
<script>
  window.__SANDBOX__ = true;
  document.documentElement.classList.add('ak-sandbox');
  document.addEventListener('DOMContentLoaded', function(){
    document.body.classList.add('ak-sandbox');
  });
  console.info('[sandbox] miniapp sandbox mode');
</script>
`;
  if (/<body[^>]*>/i.test(html)) {
    html = html.replace(/<body([^>]*)>/i, '<body$1 class="ak-sandbox">' + banner);
  } else {
    html = banner + html;
  }
  // чтобы не кэшировалось как прод
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Ak-Sandbox', '1');
  res.type('html').send(html);
}
// неочевидные пути — не линкуем из меню бота
app.get(['/sandbox', '/sandbox/', '/dev/m-lab', '/dev/miniapp-lab'], sendMiniappSandbox);


app.get('/reports', (req, res) => res.sendFile(path.join(__dirname, 'public', 'reports.html')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/test-documents', (req, res) => res.sendFile(path.join(__dirname, 'public', 'test-documents.html')));

app.use((req, res) => res.status(404).sendFile(path.join(__dirname, 'public', '404.html')));

process.on('uncaughtException', (err) => console.error('❌ Uncaught Exception:', err));
process.on('unhandledRejection', (reason) => console.error('❌ Unhandled Rejection:', reason));

// ============================================================
// 🌙 ПОЛУНОЧНАЯ ОЧИСТКА ОЧЕРЕДИ
// ============================================================
// Полуночная очистка очереди — ТОЛЬКО в режиме queue|all (не в miniapp)
const _serviceModeEarly = (process.env.SERVICE_MODE || 'all').toLowerCase();
if (_serviceModeEarly === 'queue' || _serviceModeEarly === 'all') {
  cron.schedule('0 0 * * *', async () => {
    try {
      console.log('[MIDNIGHT] 🌙 Запуск полуночной очистки…');
      const result = await db.run(`DELETE FROM queue WHERE appointment_id IS NULL`);
      console.log(`[MIDNIGHT] Удалено web-записей: ${result.changes ?? 0}`);
      await db.run(`UPDATE queue SET status = 'completed', completed_at = datetime('now') WHERE status IN ('waiting', 'called') AND appointment_id IS NOT NULL`);
      await db.run(`UPDATE counters SET value = 0 WHERE name = 'client_id_counter'`);
      logQueueEvent('выполнена полуночная очистка');
      broadcastAll({ type: 'reset' });
      console.log('[MIDNIGHT] ✅ Очистка завершена');
    } catch (e) { console.error('[MIDNIGHT] ❌ Ошибка очистки:', e); }
  });
  console.log('⏰ Cron полуночной очистки очереди включён (SERVICE_MODE=' + _serviceModeEarly + ')');
} else {
  console.log('⏰ Cron очереди пропущен (SERVICE_MODE=' + _serviceModeEarly + ')');
}

// ============================================================
// 🔌 ЗАПУСК: queue / miniapp на localhost, gateway — на сокете ISP
// SERVICE_MODE=queue|miniapp|all
//   queue   → 127.0.0.1:3010  (не трогаем при деплое миниаппа)
//   miniapp → 127.0.0.1:3011
//   all     → старое поведение (сокет + 3001), если gateway ещё нет
// ============================================================
const SERVICE_MODE = (process.env.SERVICE_MODE || 'all').toLowerCase();
const socketPath = process.env.NODE_SOCKET || '/var/www/sleepy_cat/data/nodejs/1.sock';


// Graceful shutdown — pm2 reload не рвёт SQL на середине
function setupGraceful(server) {
  const bye = (sig) => {
    console.log(`[${sig}] shutting down…`);
    try { server.close(() => process.exit(0)); } catch (_) { process.exit(0); }
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGINT', () => bye('SIGINT'));
  process.on('SIGTERM', () => bye('SIGTERM'));
}

function listenTcp(port, label) {
  const server = http.createServer(app);
  setupGraceful(server);
  server.listen(port, '127.0.0.1', () => {
    console.log(`✅ [${SERVICE_MODE}] ${label} http://127.0.0.1:${port}`);
    console.log('🔗 MAX_BOT_LINK =', process.env.MAX_BOT_LINK || '(не задан)');
  });
  return server;
}

if (SERVICE_MODE === 'queue') {
  const port = parseInt(process.env.PORT || process.env.QUEUE_PORT || '3010', 10);
  listenTcp(port, 'очередь/деканат');
} else if (SERVICE_MODE === 'miniapp') {
  const port = parseInt(process.env.PORT || process.env.MINIAPP_PORT || '3011', 10);
  listenTcp(port, 'миниапп/магазин');
} else {
  // совместимость: один процесс на сокете
  try {
    if (fs.existsSync(socketPath)) {
      fs.unlinkSync(socketPath);
      console.log(`🗑️ Старый сокет удалён: ${socketPath}`);
    }
  } catch (e) {
    console.warn('⚠️ Не удалось удалить старый сокет:', e.message);
  }
  const oldUmask = process.umask(0o000);
  app.listen(socketPath, () => {
    process.umask(oldUmask);
    try {
      fs.chmodSync(socketPath, 0o775);
      console.log('🔧 Права на сокет установлены: 775');
    } catch (err) { console.error('❌ Не удалось установить права:', err.message); }
    console.log(`🌐 [all] Веб-сервер слушает сокет ${socketPath}`);
  });
  http.createServer(app).listen(3001, '127.0.0.1', () => {
    console.log('🔗 MAX_BOT_LINK =', process.env.MAX_BOT_LINK || '(не задан, default info_kgsxa_bot)');
    console.log(`🔔 Внутренний триггер-порт 3001 запущен (только localhost)`);
  });
}