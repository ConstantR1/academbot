// src/database.js
import sqlite3 from 'sqlite3';
import { open } from 'sqlite';
import path from 'path';
import { fileURLToPath } from 'url';
import { logger } from '../logger.js';
import fs from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = path.join(__dirname, '..', 'data', 'app.sqlite');

let db;

export async function initDatabase() {
  if (db) return db;
  
  // Создаём папку data, если её нет
  const dbDir = path.dirname(DB_PATH);
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
  
  db = await open({
    filename: DB_PATH,
    driver: sqlite3.Database
  });

  // Создаём таблицы
  await db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      user_id INTEGER PRIMARY KEY,
      login TEXT UNIQUE,
      name TEXT,
      full_name TEXT,
      group_name TEXT,
      chat_id INTEGER,
      curator BOOLEAN DEFAULT 0,
      role TEXT DEFAULT 'student',
      dekant_authorized BOOLEAN DEFAULT 0,
      last_seen TEXT,
      faculty_id TEXT,
      course TEXT,
      mrs_login TEXT,
      mrs_password TEXT,
      dekanat_mode INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS appointments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT,
      time TEXT,
      user_name TEXT,
      faculty TEXT,
      course TEXT,
      user_id INTEGER,
      timestamp INTEGER,
      reason TEXT DEFAULT '',
      source TEXT DEFAULT 'web',
      is_ready INTEGER DEFAULT 0,
      status TEXT DEFAULT 'в обработке',
      date_issued DATETIME
    );

    CREATE TABLE IF NOT EXISTS queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      number TEXT NOT NULL,
      status TEXT CHECK(status IN ('waiting', 'called', 'completed')) DEFAULT 'waiting',
      created_at DATETIME,
      called_at DATETIME,
      completed_at DATETIME,
      faculty_id TEXT,
      window_id INTEGER,
      appointment_id INTEGER   -- <-- НОВАЯ КОЛОНКА
    );

    CREATE TABLE IF NOT EXISTS schedule_hashes (
      group_name TEXT PRIMARY KEY,
      hash TEXT,
      last_checked DATETIME
    );

    CREATE TABLE IF NOT EXISTS reminders_sent (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_name TEXT,
      date TEXT,
      pair_time TEXT,
      sent_at DATETIME,
      UNIQUE(group_name, date, pair_time)
    );

    CREATE TABLE IF NOT EXISTS anonymous_questions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      group_name TEXT,
      question TEXT,
      answer TEXT,
      asked_at DATETIME,
      answered_at DATETIME,
      is_answered BOOLEAN DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS schedule_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      group_name TEXT,
      date TEXT,
      pair_info TEXT,
      report_text TEXT,
      created_at DATETIME
    );

    CREATE TABLE IF NOT EXISTS counters (
      name TEXT PRIMARY KEY,
      value INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS window_settings (
      window_id INTEGER PRIMARY KEY,
      faculties TEXT NOT NULL
    );
  `);

  // Миграции для совместимости со старыми базами
  try { await db.exec(`ALTER TABLE users ADD COLUMN faculty_id TEXT`); } catch (e) {}
  try { await db.exec(`ALTER TABLE users ADD COLUMN course TEXT`); } catch (e) {}
  try { await db.exec(`ALTER TABLE appointments ADD COLUMN reason TEXT DEFAULT ''`); } catch (e) {}
  try { await db.exec(`ALTER TABLE appointments ADD COLUMN source TEXT DEFAULT 'web'`); } catch (e) {}
  try { await db.exec(`ALTER TABLE appointments ADD COLUMN is_ready INTEGER DEFAULT 0`); } catch (e) {}
  try { await db.exec(`ALTER TABLE queue ADD COLUMN faculty_id TEXT`); } catch (e) {}
  try { await db.exec(`ALTER TABLE queue ADD COLUMN window_id INTEGER`); } catch (e) {}
  try { await db.exec(`ALTER TABLE appointments ADD COLUMN status TEXT DEFAULT 'в обработке'`); } catch (e) {}
  try { await db.exec(`ALTER TABLE appointments ADD COLUMN date_issued DATETIME`); } catch (e) {}
  try { await db.exec(`ALTER TABLE users ADD COLUMN mrs_login TEXT`); } catch (e) {}
  try { await db.exec(`ALTER TABLE users ADD COLUMN mrs_password TEXT`); } catch (e) {}
  try { await db.exec(`ALTER TABLE users ADD COLUMN dekanat_mode INTEGER DEFAULT 0`); } catch (e) {}
  
  // Новая миграция: добавление appointment_id в queue
  try { await db.exec(`ALTER TABLE queue ADD COLUMN appointment_id INTEGER`); } catch (e) {
    // колонка уже существует – игнорируем
  }

  // Обновить существующие записи документов (заполнить статус и дату выдачи)
  await db.exec(`
    UPDATE appointments 
    SET status = CASE WHEN is_ready = 1 THEN 'готово' ELSE 'в обработке' END,
        date_issued = CASE WHEN is_ready = 1 THEN date ELSE NULL END
    WHERE reason LIKE 'Заказ документа%' AND status IS NULL
  `);

  // Инициализация счётчика ID для сайта
  await db.run(`INSERT OR IGNORE INTO counters (name, value) VALUES ('client_id_counter', 0)`);

  // Если таблица window_settings пуста, загружаем настройки по умолчанию
  const settingsCount = await db.get('SELECT COUNT(*) as count FROM window_settings');
  if (settingsCount.count === 0) {
    const defaultFaculties = {
      1: ['2', '3'],
      2: ['4', '5', '6'],
      3: ['7', '8']
    };
    for (const [winId, facs] of Object.entries(defaultFaculties)) {
      await db.run('INSERT INTO window_settings (window_id, faculties) VALUES (?, ?)', parseInt(winId), JSON.stringify(facs));
    }
    logger.info('Созданы настройки окон по умолчанию');
  }

  logger.info(`База данных инициализирована: ${DB_PATH}`);
  return db;
}

export function getDb() {
  if (!db) throw new Error('База данных не инициализирована');
  return db;
}

// ---------- Вспомогательные функции (оставлены как есть) ----------
export async function getNextClientIdFromDB() {
  const database = getDb();
  await database.run(`UPDATE counters SET value = value + 1 WHERE name = 'client_id_counter'`);
  const row = await database.get(`SELECT value FROM counters WHERE name = 'client_id_counter'`);
  const currentNumber = row.value;
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const letter = letters[Math.floor(currentNumber / 100)] || 'Z';
  const num = currentNumber % 100;
  return `${letter}${num.toString().padStart(2, '0')}`;
}

// ---------- Пользователи ----------
export async function getUserData(userId) {
  const row = await db.get('SELECT * FROM users WHERE user_id = ?', userId);
  if (!row) return null;
  return {
    ...row,
    curator: row.curator === 1,
    dekant_authorized: row.dekant_authorized === 1,
    group: row.group_name
  };
}

export async function findUserByLogin(login) {
  return db.get('SELECT * FROM users WHERE login = ?', login);
}

export async function updateUserData(userId, data) {
  const existing = await db.get('SELECT * FROM users WHERE user_id = ?', userId);
  if (!existing) {
    await db.run(
      `INSERT INTO users (user_id, login, name, full_name, group_name, chat_id, curator, role, dekant_authorized, last_seen, faculty_id, course, mrs_login, mrs_password)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      userId,
      data.login || null,
      data.name || null,
      data.full_name || null,
      data.group || null,
      data.chatId || null,
      data.curator ? 1 : 0,
      data.role || 'student',
      data.dekant_authorized ? 1 : 0,
      new Date().toISOString(),
      data.faculty_id || null,
      data.course || null,
      data.mrs_login || null,
      data.mrs_password || null
    );
  } else {
    const updates = [];
    const values = [];
    if (data.login !== undefined) { updates.push('login = ?'); values.push(data.login); }
    if (data.name !== undefined) { updates.push('name = ?'); values.push(data.name); }
    if (data.full_name !== undefined) { updates.push('full_name = ?'); values.push(data.full_name); }
    if (data.group !== undefined) { updates.push('group_name = ?'); values.push(data.group); }
    if (data.chatId !== undefined) { updates.push('chat_id = ?'); values.push(data.chatId); }
    if (data.curator !== undefined) { updates.push('curator = ?'); values.push(data.curator ? 1 : 0); }
    if (data.role !== undefined) { updates.push('role = ?'); values.push(data.role); }
    if (data.dekant_authorized !== undefined) { updates.push('dekant_authorized = ?'); values.push(data.dekant_authorized ? 1 : 0); }
    if (data.faculty_id !== undefined) { updates.push('faculty_id = ?'); values.push(data.faculty_id); }
    if (data.course !== undefined) { updates.push('course = ?'); values.push(data.course); }
    if (data.mrs_login !== undefined) { updates.push('mrs_login = ?'); values.push(data.mrs_login); }
    if (data.mrs_password !== undefined) { updates.push('mrs_password = ?'); values.push(data.mrs_password); }
    updates.push('last_seen = ?');
    values.push(new Date().toISOString());
    values.push(userId);
    if (updates.length) {
      await db.run(`UPDATE users SET ${updates.join(', ')} WHERE user_id = ?`, ...values);
    }
  }
}

export async function getStudentsByGroup(groupName) {
  const rows = await db.all('SELECT user_id, name, chat_id FROM users WHERE group_name = ? AND chat_id IS NOT NULL', groupName);
  return rows.map(r => ({ userId: r.user_id, name: r.name || 'Неизвестный', chatId: r.chat_id }));
}

// ---------- Приёмы ----------
export async function getAppointments() {
  return db.all('SELECT * FROM appointments ORDER BY date, time');
}

export async function getAppointmentsByDate(date) {
  return db.all('SELECT * FROM appointments WHERE date = ? ORDER BY timestamp DESC', date);
}

export async function saveAppointment({ date, time, userName, faculty, course, userId, timestamp, source, reason, status }) {
  await db.run(
    `INSERT INTO appointments (date, time, user_name, faculty, course, user_id, timestamp, source, reason, status)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    date, time, userName, faculty, course, userId ?? null, timestamp ?? Date.now(), source ?? 'web', reason ?? '', status ?? null
  );
}

export async function isTimeSlotFree(date, time) {
  const row = await db.get('SELECT COUNT(*) as count FROM appointments WHERE date = ? AND time = ?', date, time);
  return row.count === 0;
}

export async function getUpcomingAppointments(hours = 3) {
  const now = new Date();
  const limitDate = new Date(now.getTime() + hours * 60 * 60 * 1000);
  const rows = await db.all('SELECT * FROM appointments ORDER BY date, time');
  return rows.filter(a => {
    const [day, month, year] = a.date.split('.');
    const appDate = new Date(year, month - 1, day);
    if (appDate < now) return false;
    if (appDate.toDateString() === now.toDateString()) {
      const [hour, minute] = a.time.split(':');
      const appTime = new Date(now);
      appTime.setHours(parseInt(hour), parseInt(minute), 0);
      if (appTime < now) return false;
      if (appTime > limitDate) return false;
    } else if (appDate > limitDate) return false;
    return true;
  });
}

export async function setAppointmentReady(id) {
  const now = new Date().toISOString();
  await db.run(
    `UPDATE appointments SET status = 'готово', date_issued = ?, is_ready = 1 WHERE id = ?`,
    [now, id]
  );
}

export async function getActiveDocuments() {
  return db.all(
    `SELECT id, user_name, reason, date, status, user_id 
     FROM appointments 
     WHERE reason LIKE 'Заказ документа%' AND status != 'готово' 
     ORDER BY date DESC, id DESC`
  );
}

export async function getIssuedDocuments() {
  return db.all(
    `SELECT id, user_name, reason, date, date_issued 
     FROM appointments 
     WHERE reason LIKE 'Заказ документа%' AND status = 'готово' 
     ORDER BY date_issued DESC, date DESC`
  );
}

export async function updateDocumentStatus(id, newStatus) {
  const now = new Date().toISOString();
  if (newStatus === 'готово') {
    await db.run(
      `UPDATE appointments SET status = ?, date_issued = ?, is_ready = 1 WHERE id = ?`,
      [newStatus, now, id]
    );
  } else {
    await db.run(
      `UPDATE appointments SET status = ?, date_issued = NULL, is_ready = 0 WHERE id = ?`,
      [newStatus, id]
    );
  }
}

// ---------- Очередь ----------
export async function getLastQueueNumberForToday() {
  const today = new Date().toISOString().slice(0, 10);
  const row = await db.get(`SELECT number FROM queue WHERE created_at LIKE ? ORDER BY id DESC LIMIT 1`, [`${today}%`]);
  if (!row) return null;
  return row.number;
}

export async function addToQueue(prefix = 'A') {
  const lastNumber = await getLastQueueNumberForToday();
  let newNumber;
  if (lastNumber) {
    const match = lastNumber.match(/([A-Z]+)(\d+)/);
    if (match) {
      const letters = match[1];
      const num = parseInt(match[2]) + 1;
      newNumber = `${letters}${num}`;
    } else {
      newNumber = `${prefix}1`;
    }
  } else {
    newNumber = `${prefix}1`;
  }
  await db.run(`INSERT INTO queue (number, status, created_at) VALUES (?, 'waiting', datetime('now'))`, [newNumber]);
  return newNumber;
}

export async function getCurrentAndNext() {
  const current = await db.get(`SELECT * FROM queue WHERE status = 'called' ORDER BY called_at DESC LIMIT 1`);
  const next = await db.get(`SELECT * FROM queue WHERE status = 'waiting' ORDER BY created_at ASC LIMIT 1`);
  return { current, next };
}

export async function callNext() {
  await db.run(`UPDATE queue SET status = 'completed', completed_at = datetime('now') WHERE status = 'called'`);
  const next = await db.get(`SELECT * FROM queue WHERE status = 'waiting' ORDER BY created_at ASC LIMIT 1`);
  if (next) {
    await db.run(`UPDATE queue SET status = 'called', called_at = datetime('now') WHERE id = ?`, next.id);
    return next;
  }
  return null;
}

export async function resetQueue() {
  await db.run(`UPDATE queue SET status = 'waiting', called_at = NULL, completed_at = NULL WHERE status IN ('called', 'completed')`);
}

// ---------- Хэши расписания ----------
export async function getScheduleHash(groupName) {
  const row = await db.get('SELECT hash FROM schedule_hashes WHERE group_name = ?', groupName);
  return row ? row.hash : null;
}

export async function updateScheduleHash(groupName, hash) {
  await db.run(
    `INSERT INTO schedule_hashes (group_name, hash, last_checked) VALUES (?, ?, datetime('now'))
     ON CONFLICT(group_name) DO UPDATE SET hash = ?, last_checked = datetime('now')`,
    groupName, hash, hash
  );
}

// ---------- Напоминалки ----------
export async function isReminderSent(groupName, date, pairTime) {
  const row = await db.get(
    'SELECT 1 FROM reminders_sent WHERE group_name = ? AND date = ? AND pair_time = ?',
    groupName, date, pairTime
  );
  return !!row;
}

export async function markReminderSent(groupName, date, pairTime) {
  await db.run(
    'INSERT INTO reminders_sent (group_name, date, pair_time, sent_at) VALUES (?, ?, ?, datetime("now"))',
    groupName, date, pairTime
  );
}

// ---------- Анонимные вопросы ----------
export async function addAnonymousQuestion(userId, groupName, question) {
  await db.run('INSERT INTO anonymous_questions (user_id, group_name, question, asked_at) VALUES (?, ?, ?, datetime("now"))', userId, groupName, question);
}

export async function getUnansweredQuestions(groupName) {
  return db.all('SELECT * FROM anonymous_questions WHERE group_name = ? AND is_answered = 0 ORDER BY asked_at ASC', groupName);
}

export async function answerQuestion(questionId, answer) {
  const question = await db.get('SELECT user_id FROM anonymous_questions WHERE id = ?', questionId);
  await db.run(
    'UPDATE anonymous_questions SET answer = ?, answered_at = datetime("now"), is_answered = 1 WHERE id = ?',
    answer, questionId
  );
  return question ? question.user_id : null;
}

// ---------- Жалобы на расписание ----------
export async function addScheduleReport(userId, groupName, date, pairInfo, reportText) {
  await db.run(
    'INSERT INTO schedule_reports (user_id, group_name, date, pair_info, report_text, created_at) VALUES (?, ?, ?, ?, ?, datetime("now"))',
    userId, groupName, date, pairInfo, reportText
  );
}

// ---------- Избранное время ----------
export async function getUserFavoriteBookingTime(userId) {
  const rows = await db.all(
    `SELECT time, strftime('%w', date, 'unixepoch') as weekday, COUNT(*) as cnt FROM appointments WHERE user_id = ? GROUP BY time, weekday ORDER BY cnt DESC LIMIT 1`,
    userId
  );
  if (rows.length === 0) return null;
  return { time: rows[0].time, weekday: parseInt(rows[0].weekday), count: rows[0].cnt };
}