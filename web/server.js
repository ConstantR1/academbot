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
app.use(express.static(path.join(__dirname, 'public')));

await initDatabase();
const db = getDb();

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

// ===== Загружаем группы =====
let groupsList = [];
try {
  const module = await import('../src/services/groups.js');
  if (module.loadGroups) {
    await module.loadGroups();
    groupsList = module.groups || [];
  } else {
    groupsList = module.groups || [];
  }
  console.log(`✅ Загружено групп: ${groupsList.length}`);
} catch (e) {
  console.error('❌ Ошибка загрузки списка групп:', e.message);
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
    const items = await db.all(`SELECT * FROM shop_items WHERE is_active = 1 ORDER BY category, price`);
    let purchaseCounts = {};
    if (userId) {
      const purchases = await db.all(`SELECT item_id, COUNT(*) as cnt FROM user_purchases WHERE user_id = ? GROUP BY item_id`, userId);
      for (const p of purchases) purchaseCounts[p.item_id] = p.cnt;
    }
    const enriched = items.map(item => ({
      ...item,
      metadata: item.metadata ? JSON.parse(item.metadata) : {},
      purchasedCount: purchaseCounts[item.id] || 0,
      canBuy: (item.max_per_user === 0 || (purchaseCounts[item.id] || 0) < item.max_per_user)
    }));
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
    await db.run('COMMIT');
    const newBal = (await db.get('SELECT coins FROM users WHERE user_id = ?', userId)).coins;
    res.json({ success: true, newBalance: newBal, item: item.name });
  } catch (e) { try { await db.run('ROLLBACK'); } catch (e2) {} console.error(e); res.status(500).json({ error: 'Ошибка сервера' }); }
});

app.get('/api/miniapp/coins-profile', async (req, res) => {
  const userId = parseInt(req.query.user_id);
  if (!userId) return res.status(400).json({ error: 'user_id required' });
  try {
    const user = await db.get(`SELECT user_id, full_name, name, group_name, coins, avatar_url, nickname, equipped_frame_id, equipped_prefix_id, referred_by FROM users WHERE user_id = ?`, userId);
    if (!user) return res.json({ user: null });
    
    const refCount = await db.get('SELECT COUNT(*) as cnt FROM users WHERE referred_by = ?', userId);
    
    const inventory = await db.all(`SELECT ui.*, si.name, si.icon, si.image_url, si.category, si.metadata, si.description FROM user_inventory ui JOIN shop_items si ON si.id = ui.item_id WHERE ui.user_id = ? ORDER BY ui.purchased_at DESC`, userId);
    const purchases = await db.all(`SELECT up.purchased_at, si.name, si.icon, si.image_url, si.price, si.category FROM user_purchases up JOIN shop_items si ON si.id = up.item_id WHERE up.user_id = ? ORDER BY up.purchased_at DESC LIMIT 50`, userId);

    const totalUsers = (await db.get('SELECT COUNT(*) as cnt FROM users')).cnt || 1;
    const achievements = await db.all(`
      SELECT a.*, ua.earned_at, 
      (SELECT COUNT(*) FROM user_achievements WHERE achievement_id = a.id) as owners_count
      FROM user_achievements ua 
      JOIN achievements a ON a.id = ua.achievement_id 
      WHERE ua.user_id = ? 
      ORDER BY ua.earned_at DESC
    `, userId);

    const achievementsWithPercent = achievements.map(a => ({
      ...a,
      percent: Math.round((a.owners_count / totalUsers) * 100)
    }));

    let frame = null, prefix = null;
    if (user.equipped_frame_id) frame = await db.get('SELECT * FROM shop_items WHERE id = ?', user.equipped_frame_id);
    if (user.equipped_prefix_id) prefix = await db.get('SELECT * FROM shop_items WHERE id = ?', user.equipped_prefix_id);
    
    res.json({
      user: { ...user, nickname: user.nickname || user.full_name || user.name || `Студент ${userId}` },
      inventory: inventory.map(i => ({ ...i, metadata: i.metadata ? JSON.parse(i.metadata) : {} })),
      equippedFrame: frame ? { ...frame, metadata: frame.metadata ? JSON.parse(frame.metadata) : {} } : null,
      equippedPrefix: prefix ? { ...prefix, metadata: prefix.metadata ? JSON.parse(prefix.metadata) : {} } : null,
      purchases,
      achievements: achievementsWithPercent,
      refCount: refCount.cnt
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
    else return res.status(400).json({ error: 'Неверный тип' });
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

app.post('/api/miniapp/unequip', async (req, res) => {
  const { userId, type } = req.body;
  if (!userId || !type) return res.status(400).json({ error: 'Не переданы параметры' });
  try {
    if (type === 'frame') await db.run('UPDATE users SET equipped_frame_id = NULL WHERE user_id = ?', userId);
    else if (type === 'prefix') await db.run('UPDATE users SET equipped_prefix_id = NULL WHERE user_id = ?', userId);
    res.json({ success: true });
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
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

app.get('/api/miniapp/leaderboard', async (req, res) => {
  try {
    const top = await db.all(`SELECT user_id, full_name, name, group_name, coins, avatar_url, nickname, equipped_frame_id, equipped_prefix_id FROM users WHERE dekant_authorized = 1 ORDER BY coins DESC LIMIT 50`);
    const enriched = [];
    for (const u of top) {
      let frame = null, prefix = null;
      if (u.equipped_frame_id) frame = await db.get('SELECT id, name, metadata FROM shop_items WHERE id = ?', u.equipped_frame_id);
      if (u.equipped_prefix_id) prefix = await db.get('SELECT id, name, metadata FROM shop_items WHERE id = ?', u.equipped_prefix_id);
      enriched.push({
        ...u,
        nickname: u.nickname || u.full_name || u.name || `Студент ${u.user_id}`,
        frame: frame ? { ...frame, metadata: frame.metadata ? JSON.parse(frame.metadata) : {} } : null,
        prefix: prefix ? { ...prefix, metadata: prefix.metadata ? JSON.parse(prefix.metadata) : {} } : null
      });
    }
    res.json(enriched);
  } catch (e) { console.error(e); res.status(500).json({ error: 'Ошибка сервера' }); }
});

// ===== РЕФЕРАЛЬНАЯ СИСТЕМА =====
app.post('/api/miniapp/apply-referral', async (req, res) => {
  const { userId, refCode } = req.body;
  if (!userId || !refCode) return res.status(400).json({ error: 'Неверные данные' });
  
  try {
    const user = await db.get('SELECT referred_by FROM users WHERE user_id = ?', userId);
    if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
    if (user.referred_by) return res.status(400).json({ error: 'Вы уже использовали реферальный код.' });
    
    const refUserId = parseInt(refCode);
    if (isNaN(refUserId) || refUserId === parseInt(userId)) return res.status(400).json({ error: 'Неверный код.' });
    
    const inviter = await db.get('SELECT user_id FROM users WHERE user_id = ?', refUserId);
    if (!inviter) return res.status(400).json({ error: 'Пригласивший не найден.' });
    
    await db.run('UPDATE users SET referred_by = ?, coins = coins + 50 WHERE user_id = ?', refUserId, userId);
    await db.run('UPDATE users SET coins = coins + 100 WHERE user_id = ?', refUserId);
    
    await db.run('INSERT INTO coin_transactions (user_id, amount, reason) VALUES (?, 50, ?)', userId, 'Бонус за регистрацию по реф-ссылке');
    await db.run('INSERT INTO coin_transactions (user_id, amount, reason) VALUES (?, 100, ?)', refUserId, 'Бонус за приглашение друга');
    
    res.json({ success: true, bonus: 50 });
  } catch (e) { res.status(500).json({ error: 'Ошибка сервера' }); }
});

// ==========================================
// ===== АДМИНКА ДОСТИЖЕНИЙ =====
// ==========================================
app.get('/api/admin/achievements', checkAdminPass, async (req, res) => {
  const achs = await db.all('SELECT * FROM achievements');
  res.json(achs);
});

app.post('/api/admin/achievements', checkAdminPass, async (req, res) => {
  const { id, name, description, icon, color } = req.body;
  try {
    await db.run(`INSERT OR REPLACE INTO achievements (id, name, description, icon, color) VALUES (?, ?, ?, ?, ?)`,
      id, name, description, icon || '🏆', color || '#c49c48');
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/admin/achievements/:id', checkAdminPass, async (req, res) => {
  await db.run('DELETE FROM achievements WHERE id = ?', req.params.id);
  res.json({ success: true });
});

app.post('/api/admin/achievements/award', checkAdminPass, async (req, res) => {
  const { userId, achievementId } = req.body;
  try {
    await db.run('INSERT INTO user_achievements (user_id, achievement_id) VALUES (?, ?)', userId, achievementId);
    res.json({ success: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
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

app.get('/admin-shop', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin-shop.html')));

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
  console.log(`🔔 Внутренний триггер-порт 3001 запущен (только localhost)`);
});