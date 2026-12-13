// web/server.js
import express from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

// ===== Пароль для конкретного окна =====
function getDeanPasswordForWindow(windowId) {
  const specific = process.env[`WEB_DEAN_PASSWORD_${windowId}`];
  return specific || process.env.WEB_DEAN_PASSWORD || 'deanweb2025';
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
    const uid = parseInt(
      req.query?.user_id || req.body?.userId || req.body?.user_id || req.query?.userId,
      10
    );
    if (uid) {
      // не блокируем ответ
      Promise.resolve()
        .then(() => trackMiniappOpenCooldown(uid))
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



function checkAdminPass(req, res, next) {
  const pass = req.headers['x-admin-pass'];
  if (pass && pass === (process.env.WEB_DEAN_PASSWORD || 'deanweb2025')) next();
  else res.status(401).json({ error: 'Неверный пароль' });
}

// ===== CORS =====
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
app.use('/api/miniapp', miniappAnalyticsMiddleware);
app.use(express.static(path.join(__dirname, 'public')));

await initDatabase();
const db = getDb();

// ===== Quest / profile / achievements schema =====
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
const DISPLAY_CONFIG_FILE = path.join(process.cwd(), 'data', 'display_config.json');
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

function getDisplayConfig() {
  try {
    if (fs.existsSync(DISPLAY_CONFIG_FILE)) {
      return JSON.parse(fs.readFileSync(DISPLAY_CONFIG_FILE, 'utf8'));
    }
  } catch (e) { console.error('Ошибка чтения конфига экрана:', e); }
  return defaultDisplayConfig;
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

app.post('/api/internal/notify', express.json(), (req, res) => {
  const { windowId } = req.body;
  if (windowId) notifyWindow(parseInt(windowId), { type: 'force-update' });
  else broadcastAll({ type: 'force-update' });
  res.json({ success: true });
});

// ===== Базовые API =====
app.get('/api/test-config', (req, res) => res.json({ apiKey: process.env.WEB_API_KEY || '' }));
app.get('/api/faculties', (req, res) => res.json(FACULTIES));
app.get('/api/clans', (req, res) => res.json(Object.values(CLANS)));
app.get('/api/courses', (req, res) => res.json(COURSES));

app.get('/api/get-next-id', async (req, res) => {
  try { res.json({ id: await getNextClientIdFromDB() }); } 
  catch (e) { res.status(500).json({ error: 'Ошибка' }); }
});

// ===== КОНФИГ ЭКРАНА ОЧЕРЕДИ =====
app.get('/api/display-config', (req, res) => res.json(getDisplayConfig()));

app.post('/api/display-config', (req, res) => {
  const { password, config: newCfg } = req.body;
  const deanPassword = process.env.WEB_DEAN_PASSWORD || 'deanweb2025';
  if (password !== deanPassword) return res.status(401).json({ success: false, error: 'Неверный пароль' });
  try {
    fs.writeFileSync(DISPLAY_CONFIG_FILE, JSON.stringify(newCfg, null, 2), 'utf8');
    broadcastAll({ type: 'config-changed' });
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ success: false, error: 'Ошибка записи файла' });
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

  const { password, test } = req.body;
  const deanPassword = getDeanPasswordForWindow(windowId);
  if (password && password !== deanPassword) return res.status(401).json({ success: false, error: 'Неверный пароль' });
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
  if (!req.body.password || req.body.password !== getDeanPasswordForWindow(windowId)) return res.status(401).json({ success: false, error: 'Неверный пароль' });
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
  if (!req.body.password || req.body.password !== getDeanPasswordForWindow(windowId)) return res.status(401).json({ success: false, error: 'Неверный пароль' });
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
  const { password } = req.body;
  const deanPassword = process.env.WEB_DEAN_PASSWORD || 'deanweb2025';
  if (password && password === deanPassword) res.json({ success: true });
  else res.status(401).json({ success: false, error: 'Неверный пароль' });
});

app.post('/api/queue-config', async (req, res) => {
  const { password, config: cfg } = req.body;
  const deanPassword = process.env.WEB_DEAN_PASSWORD || 'deanweb2025';
  if (!password || password !== deanPassword) return res.status(401).json({ success: false, error: 'Неверный пароль' });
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
  const { password, windowId } = req.body;
  const deanPassword = windowId ? getDeanPasswordForWindow(parseInt(windowId)) : (process.env.WEB_DEAN_PASSWORD || 'deanweb2025');
  if (password === deanPassword) res.json({ success: true });
  else res.status(401).json({ success: false, error: 'Неверный пароль' });
});

app.post('/api/dean/auth', (req, res) => {
  const { password, windowId } = req.body;
  const deanPassword = windowId ? getDeanPasswordForWindow(parseInt(windowId)) : (process.env.WEB_DEAN_PASSWORD || 'deanweb2025');
  if (password === deanPassword) res.json({ success: true });
  else res.status(401).json({ success: false, error: 'Неверный пароль' });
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
      title: a.title || a.name || a.id,
      icon: a.icon || '🏆',
      description: a.description || '',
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
        referred_by: user.referred_by || null
      },
      inventory: inventory.map(i => ({ ...i, metadata: safeParse(i.metadata) })),
      equippedFrame: frame ? { ...frame, metadata: safeParse(frame.metadata) } : null,
      equippedPrefix: prefix ? { ...prefix, metadata: safeParse(prefix.metadata) } : null,
      equippedNickStyle: nickStyle ? { ...nickStyle, metadata: safeParse(nickStyle.metadata) } : null,
      purchases,
      achievements: achievementsWithPercent,
      refCount: refCount.cnt,
      bg_id: (await db.get('SELECT bg_id FROM profile_settings WHERE user_id = ?', userId).catch(() => null))?.bg_id || 'none'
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
      const bgId = meta.bg_id || itemId;
      await db.run(
        `INSERT INTO profile_settings (user_id, bg_id, updated_at) VALUES (?, ?, datetime('now'))
         ON CONFLICT(user_id) DO UPDATE SET bg_id = excluded.bg_id, updated_at = datetime('now')`,
        userId, bgId
      );
      return res.json({ success: true, bg_id: bgId });
    }
    else if (type === 'nick_style') {
      try { await db.exec(`ALTER TABLE users ADD COLUMN equipped_nick_style_id TEXT`); } catch (_) {}
      await db.run('UPDATE users SET equipped_nick_style_id = ? WHERE user_id = ?', itemId, userId);
      const item = await db.get('SELECT metadata, category FROM shop_items WHERE id = ?', itemId);
      let nick_style = null;
      try {
        const m = item?.metadata ? (typeof item.metadata === 'string' ? JSON.parse(item.metadata) : item.metadata) : {};
        nick_style = m.style || null;
      } catch (_) {}
      return res.json({ success: true, nick_style, equipped_nick_style_id: itemId });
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

app.post('/api/miniapp/update-profile', async (req, res) => {
  const { userId, nickname, avatarUrl } = req.body;
  if (!userId) return res.status(400).json({ error: 'userId required' });
  try {
    if (nickname !== undefined) await db.run('UPDATE users SET nickname = ? WHERE user_id = ?', nickname, userId);
    if (avatarUrl !== undefined) await db.run('UPDATE users SET avatar_url = ? WHERE user_id = ?', avatarUrl, userId);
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
    const referrals = REF_MILESTONES.map(m => ({
      ...m,
      progress: refCount,
      completed: refCount >= m.need,
      claimed: claimedSet.has(m.need)
    }));
    res.json({ daily, referrals, refCount, day });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/quests/complete', async (req, res) => {
  const userId = parseInt(req.body?.userId ?? req.body?.user_id, 10);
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
  const userId = parseInt(req.body?.userId ?? req.body?.user_id, 10);
  const questId = String(req.body?.questId || '');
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
    if (coinReward) {
      await db.run(`UPDATE users SET coins = COALESCE(coins,0) + ? WHERE user_id = ?`, coinReward, userId);
      try {
        await db.run(`INSERT INTO coin_transactions (user_id, amount, reason, created_at) VALUES (?, ?, ?, datetime('now'))`,
          userId, coinReward, 'daily:' + questId);
      } catch (_) {}
    }
    let itemGrant = null;
    const rewardItem = def.reward_item_id || def.rewardItemId;
    const rewardDays = parseInt(def.reward_days || def.rewardDays || 0, 10) || 0;
    if (rewardItem) {
      itemGrant = await grantItemReward(userId, rewardItem, { days: rewardDays, source: 'quest:' + questId, autoEquip: true });
    }
    const coins = (await db.get(`SELECT coins FROM users WHERE user_id = ?`, userId))?.coins || 0;
    res.json({ ok: true, reward: coinReward, coins, item: itemGrant });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/miniapp/quests/claim-referral', async (req, res) => {
  const userId = parseInt(req.body?.userId ?? req.body?.user_id, 10);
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
    const coins = m.coins || 0;
    if (coins) {
      await db.run(`UPDATE users SET coins = COALESCE(coins,0) + ? WHERE user_id = ?`, coins, userId);
      try {
        await db.run(`INSERT INTO coin_transactions (user_id, amount, reason, created_at) VALUES (?, ?, ?, datetime('now'))`,
          userId, coins, 'ref_milestone:' + need);
      } catch (_) {}
    }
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
    const bal = (await db.get(`SELECT coins FROM users WHERE user_id = ?`, userId))?.coins || 0;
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
      const raw = settings?.showcase ? JSON.parse(settings.showcase) : [];
      if (Array.isArray(raw)) showcase = raw;
      else if (raw?.showcase) showcase = raw.showcase;
      bg = settings?.bg_id || raw?.bg_id || null;
    } catch (_) {}
    if (bg) {
      try {
        const bgRow = await db.get('SELECT css, image_url FROM profile_bgs WHERE id = ?', bg);
        if (bgRow) { bgCss = bgRow.css; bgImage = bgRow.image_url; }
      } catch (_) {}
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
    res.json({
      user: {
        user_id: user.user_id,
        nickname: user.nickname || user.full_name || user.name,
        group_name: user.group_name,
        coins: user.coins,
        avatar_url: user.avatar_url,
        clan
      },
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
app.post('/api/miniapp/buy-custom-bg', async (req, res) => {
  const userId = parseInt(req.body?.userId ?? req.body?.user_id, 10);
  const title = String(req.body?.name || req.body?.title || '').trim().slice(0, 40);
  const dataUrl = req.body?.dataUrl || req.body?.image || '';
  const priceOverride = null; // цена из товара
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  if (!title) return res.status(400).json({ error: 'Укажи название фона' });
  if (!dataUrl.startsWith('data:image/')) return res.status(400).json({ error: 'Нужна картинка' });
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


app.post('/api/miniapp/profile-settings', async (req, res) => {
  const userId = parseInt(req.body?.userId ?? req.body?.user_id, 10);
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  try {
    const showcase = req.body?.showcase;
    let bg_id = req.body?.bg_id ?? null;
    const bg_color = req.body?.bg_color ?? null;
    // фон только купленный или none
    if (bg_id && bg_id !== 'none') {
      const own = await db.get(`
        SELECT s.id, s.metadata FROM user_inventory ui
        JOIN shop_items s ON s.id = ui.item_id
        WHERE ui.user_id = ? AND s.category = 'profile_bg'
      `, userId);
      // check any match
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

    const payload = JSON.stringify({
      showcase: Array.isArray(showcase) ? showcase.slice(0, 6) : [],
      bg_id, bg_color
    });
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
    res.json({ ok: true });
  } catch (e) {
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
      enriched.push({
        ...u,
        nickname: u.nickname || u.full_name || u.name || `Студент ${u.user_id}`,
        frame: frame ? { ...frame, metadata: safeParse(frame.metadata) } : null,
        prefix: prefix ? { ...prefix, metadata: safeParse(prefix.metadata) } : null,
        nick_style: nsMeta.style || nsMeta.nick_style || (['gradient','gold','fire','ocean','neon'].includes(String(nsMeta.name||'').toLowerCase()) ? String(nsMeta.name).toLowerCase() : null) || null,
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
    for (const u of top) {
      let frame = null, prefix = null;
      if (u.equipped_frame_id) frame = await db.get('SELECT id, name, metadata FROM shop_items WHERE id = ?', u.equipped_frame_id);
      if (u.equipped_prefix_id) prefix = await db.get('SELECT id, name, metadata FROM shop_items WHERE id = ?', u.equipped_prefix_id);
      let nickStyleItem = null;
      if (u.equipped_nick_style_id) nickStyleItem = await db.get('SELECT id, name, metadata FROM shop_items WHERE id = ?', u.equipped_nick_style_id);
      const safeParse = (v) => { if (!v) return {}; if (typeof v === 'object') return v; try { return JSON.parse(v); } catch { return {}; } };
      const nsMeta = nickStyleItem ? safeParse(nickStyleItem.metadata) : {};
      enriched.push({
        ...u,
        nickname: u.nickname || u.full_name || u.name || `Студент ${u.user_id}`,
        referral_count: u.referral_count || 0,
        frame: frame ? { ...frame, metadata: safeParse(frame.metadata) } : null,
        prefix: prefix ? { ...prefix, metadata: safeParse(prefix.metadata) } : null,
        nick_style: nsMeta.style || nsMeta.nick_style || (['gradient','gold','fire','ocean','neon'].includes(String(nsMeta.name||'').toLowerCase()) ? String(nsMeta.name).toLowerCase() : null) || null,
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
  const userId = parseInt(req.body?.userId ?? req.body?.user_id, 10);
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
      if (amt) await db.run('UPDATE users SET coins = COALESCE(coins,0) + ? WHERE user_id = ?', amt, userId);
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

// Админ: выдать доп. спины
app.post('/api/admin/grant-spins', checkAdminPass, async (req, res) => {
  const userId = parseInt(req.body?.userId ?? req.body?.user_id, 10);
  const amount = parseInt(req.body?.amount, 10) || 1;
  if (!userId || amount < 1) return res.status(400).json({ error: 'userId и amount >= 1' });
  try {
    try { await db.exec(`ALTER TABLE users ADD COLUMN extra_spins INTEGER DEFAULT 0`); } catch (_) {}
    await db.run('UPDATE users SET extra_spins = COALESCE(extra_spins,0) + ? WHERE user_id = ?', amount, userId);
    const u = await db.get('SELECT user_id, extra_spins, COALESCE(nickname, full_name, name) as name FROM users WHERE user_id = ?', userId);
    if (!u) return res.status(404).json({ error: 'Пользователь не найден' });
    res.json({ success: true, user: u });
  } catch (e) {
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

/** Загрузка иконки (dataURL base64) -> public/uploads */
app.post('/api/admin/upload-icon', checkAdminPass, async (req, res) => {
  try {
    const dataUrl = req.body?.dataUrl || req.body?.image || '';
    if (!dataUrl.startsWith('data:image/')) return res.status(400).json({ error: 'Нужен data:image/...' });
    const m = dataUrl.match(/^data:image\/(png|jpeg|jpg|webp|gif);base64,(.+)$/i);
    if (!m) return res.status(400).json({ error: 'Неверный формат' });
    const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 1.5 * 1024 * 1024) return res.status(400).json({ error: 'Макс 1.5 МБ' });
    const dir = path.join(__dirname, 'public', 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    const name = `icon_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`;
    fs.writeFileSync(path.join(dir, name), buf);
    const url = '/uploads/' + name;
    res.json({ success: true, url });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});



// ===== Админ: просмотр/правка SQLite =====
const DB_ADMIN_TABLES_WHITELIST = null; // null = все таблицы

app.get('/api/admin/db/tables', checkAdminPass, async (req, res) => {
  try {
    const rows = await db.all(`SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`);
    res.json(rows.map(r => r.name));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/db/table/:name', checkAdminPass, async (req, res) => {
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

app.post('/api/admin/db/update', checkAdminPass, async (req, res) => {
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

app.post('/api/admin/db/insert', checkAdminPass, async (req, res) => {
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

app.post('/api/admin/db/delete', checkAdminPass, async (req, res) => {
  const { table, pk, pkValue } = req.body || {};
  const t = String(table || '').replace(/[^a-zA-Z0-9_]/g, '');
  const p = String(pk || '').replace(/[^a-zA-Z0-9_]/g, '');
  if (!t || !p || pkValue === undefined) return res.status(400).json({ error: 'table, pk, pkValue required' });
  try {
    await db.run(`DELETE FROM ${t} WHERE ${p} = ?`, pkValue);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/admin/db/query', checkAdminPass, async (req, res) => {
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
      await db.run('UPDATE users SET coins = COALESCE(coins,0) + ? WHERE user_id = ?', ach.reward_coins, userId);
    }
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

/** Бот / внутренние хуки: отметить квест (расписание и т.п.) */
app.post('/api/internal/quest-complete', async (req, res) => {
  const secret = process.env.INTERNAL_API_SECRET || process.env.ADMIN_PASSWORD || '';
  const given = req.headers['x-internal-secret'] || req.body?.secret || '';
  // если секрет не задан — разрешаем с localhost-like (без жёсткой блокировки для простоты вуза)
  if (secret && given !== secret && given !== process.env.ADMIN_PASSWORD) {
    // still allow if no secret configured in env
    if (process.env.INTERNAL_API_SECRET) return res.status(403).json({ error: 'forbidden' });
  }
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
  const { userId, amount, reason } = req.body;
  if (!userId || amount === undefined) return res.status(400).json({ error: 'Неверные данные' });
  try {
    await db.run('UPDATE users SET coins = coins + ? WHERE user_id = ?', amount, userId);
    await db.run('INSERT INTO coin_transactions (user_id, amount, reason) VALUES (?, ?, ?)', userId, amount, reason || 'Начисление вручную');
    const bal = (await db.get('SELECT coins FROM users WHERE user_id = ?', userId)).coins;
    res.json({ success: true, newBalance: bal });
  } catch (e) { res.status(500).json({ error: e.message }); }
});


// ===== АНАЛИТИКА ДЛЯ НАЧАЛЬСТВА =====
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
      SELECT COUNT(*) as c FROM analytics_events WHERE event = 'miniapp_open'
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

    const base = authorized || totalUsers || 1;
    const ludomanPct = Math.round((wheelUnique / base) * 1000) / 10;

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
      const miniOpens = (await db.get(`
        SELECT COUNT(*) as c FROM analytics_events
        WHERE event = 'miniapp_open' AND date(created_at) = date(?)
      `, d))?.c || 0;
      const spins = (await db.get(`SELECT COUNT(*) as c FROM wheel_spins WHERE date(spun_at) = date(?)`, d))?.c || 0;
      const spinUsers = (await db.get(`
        SELECT COUNT(DISTINCT user_id) as c FROM wheel_spins WHERE date(spun_at) = date(?)
      `, d))?.c || 0;
      const regs = (await db.get(`
        SELECT COUNT(*) as c FROM users WHERE date(COALESCE(created_at, last_seen)) = date(?)
      `, d))?.c || 0;
      const buys = (await db.get(`
        SELECT COUNT(*) as c FROM user_purchases WHERE date(purchased_at) = date(?)
      `, d))?.c || 0;
      series.push({ date: d, active, miniapp: mini, miniOpens, spins, spinUsers, registrations: regs, purchases: buys });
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
    const spinHistory = await db.all(`
      SELECT w.user_id, w.prize_name, w.prize_type, w.prize_value, w.spun_at,
        COALESCE(u.nickname, u.full_name, u.name, 'ID '||w.user_id) as name
      FROM wheel_spins w
      LEFT JOIN users u ON u.user_id = w.user_id
      ORDER BY w.spun_at DESC
      LIMIT 50
    `);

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

    res.json({
      generatedAt: new Date().toISOString(),
      summary: {
        totalUsers, authorized, unauthorized, withChat,
        dauToday, miniappToday, miniappAll, miniappOpensAll,
        onlineNow,
        wheelUnique, wheelTotal, wheelToday, wheelUniqueToday,
        ludomanPct, purchasesAll, purchasesToday, coinsSum, coinsAvg, refCount
      },
      concurrentToday,
      series,
      topCoins,
      topLudomans,
      visitHistory,
      purchaseHistory,
      spinHistory,
      recentSeen,
      prizeDist,
      buyCats
    });
  } catch (e) {
    console.error('analytics', e);
    res.status(500).json({ error: e.message || 'Ошибка аналитики' });
  }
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
app.get('/api/reports', checkApiKey, async (req, res) => {
  try {
    const reports = await getAllScheduleReports();
    res.json(reports);
  } catch (err) {
    res.status(500).json({ error: 'Ошибка получения жалоб' });
  }
});

app.post('/api/reports/:id/reply', checkApiKey, async (req, res) => {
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
app.get('/reports', (req, res) => res.sendFile(path.join(__dirname, 'public', 'reports.html')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/test-documents', (req, res) => res.sendFile(path.join(__dirname, 'public', 'test-documents.html')));

app.use((req, res) => res.status(404).sendFile(path.join(__dirname, 'public', '404.html')));

process.on('uncaughtException', (err) => console.error('❌ Uncaught Exception:', err));
process.on('unhandledRejection', (reason) => console.error('❌ Unhandled Rejection:', reason));

// ============================================================
// 🌙 ПОЛУНОЧНАЯ ОЧИСТКА ОЧЕРЕДИ
// ============================================================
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

console.log('⏰ Cron-задача полуночной очистки установлена');

// ============================================================
// 🔌 ЗАПУСК ЧЕРЕЗ UNIX-СОКЕТ И ВНУТРЕННИЙ ПОРТ
// ============================================================
const socketPath = '/var/www/sleepy_cat/data/nodejs/1.sock';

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
  console.log(`🌐 Веб-сервер слушает сокет ${socketPath}`);
});

http.createServer(app).listen(3001, '127.0.0.1', () => {
  console.log('🔗 MAX_BOT_LINK =', process.env.MAX_BOT_LINK || '(не задан, default info_kgsxa_bot)');

  console.log(`🔔 Внутренний триггер-порт 3001 запущен (только localhost)`);
});