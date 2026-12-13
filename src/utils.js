// src/utils.js
import { Keyboard } from '@maxhub/max-bot-api';
import { logger } from './logger.js';
import http from 'http';
import fs from 'fs';
import path from 'path';

// ===== ЛОГИРОВАНИЕ ОЧЕРЕДИ =====
const QUEUE_LOG_FILE = path.resolve(process.cwd(), 'data', 'queue.log');

export function logQueueEvent(message) {
  const time = new Date().toLocaleTimeString('ru-RU');
  const logLine = `[${time}] - ${message}\n`;
  try {
    fs.appendFileSync(QUEUE_LOG_FILE, logLine, 'utf8');
    console.log(`[QUEUE LOG] ${logLine.trim()}`);
  } catch (err) {
    console.error('Ошибка записи в лог очереди:', err);
  }
}

// ===== ФОРС-ОБНОВЛЕНИЕ ЭКРАНА =====
export function triggerQueueUpdate(windowId = null) {
  const data = JSON.stringify({ windowId });
  const req = http.request({
    hostname: '127.0.0.1', port: 3001, path: '/api/internal/notify', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) }
  }, (res) => { res.resume(); });
  req.on('error', (e) => logger.error('UTILS', 'Ошибка форс-обновления:', e.message));
  req.write(data);
  req.end();
}

// ===== ХЕЛПЕРЫ =====
export function getChatId(ctx) {
  return ctx.chat?.id ||
         ctx.update?.message?.recipient?.chat_id ||
         ctx.update?.callback?.message?.recipient?.chat_id ||
         ctx.update?.chat_id;
}

export function getUserId(ctx) {
  return ctx.from?.id ||
         ctx.update?.message?.sender?.user_id ||
         ctx.update?.callback?.user?.user_id ||
         ctx.update?.message?.recipient?.user_id ||
         ctx.update?.user?.user_id;
}

export async function sendMessage(chatId, text, extra = {}) {
  const { bot } = await import('./bot.js');
  return await bot.api.sendMessageToChat(chatId, text, extra);
}

export async function sendMessageToUser(userId, text, options = {}) {
  const { bot } = await import('./bot.js');
  return bot.api.sendMessageToUser(userId, text, options);
}

export async function answerCallback(callbackId, text = '') {
  try {
    const { bot } = await import('./bot.js');
    await bot.api.answerOnCallback(callbackId, { notification: text || ' ' });
  } catch (e) {
    logger.error('UTILS', 'Ошибка answerCallback:', e.message);
  }
}

export async function deleteMessage(chatId, messageId) {
  try {
    const { bot } = await import('./bot.js');
    return await bot.api.deleteMessage(messageId);
  } catch (e) {
    logger.error('UTILS', 'Ошибка deleteMessage:', e.message);
  }
}

export function normalizeButtons(buttons) {
  if (buttons && typeof buttons === 'object' && !Array.isArray(buttons)) {
    if (buttons.payload?.buttons) return buttons.payload.buttons;
    if (Array.isArray(buttons.buttons)) return buttons.buttons;
    throw new Error('Не удалось извлечь массив кнопок');
  }
  if (!Array.isArray(buttons)) throw new Error('buttons должен быть массивом');
  return buttons;
}

export function buildKeyboard(buttons) {
  const arr = normalizeButtons(buttons);
  return Keyboard.inlineKeyboard(
    arr.map(row =>
      row.map(btn => {
        if (btn.url) return Keyboard.button.link(btn.text, btn.url);
        return Keyboard.button.callback(btn.text, btn.payload);
      })
    )
  );
}

export async function sendMessageWithKeyboard(chatId, text, buttons) {
  const keyboard = buildKeyboard(buttons);
  return await sendMessage(chatId, text, { attachments: [keyboard] });
}

// Восстановленная функция для booking.js
export async function editMessageWithKeyboard(chatId, messageId, text, buttons) {
  try {
    const { bot } = await import('./bot.js');
    const keyboard = buildKeyboard(buttons);
    return await bot.api.editMessage(messageId, { text, attachments: [keyboard] });
  } catch (e) {
    logger.error('UTILS', 'Ошибка редактирования:', e.message);
    try { await deleteMessage(chatId, messageId); } catch (err) {}
    return await sendMessageWithKeyboard(chatId, text, buttons);
  }
}

export function extractMid(msg) {
  if (!msg) return null;
  return msg.body?.mid || msg.message?.body?.mid || msg.mid || msg.message_id || null;
}

export async function botReply(ctx, text, opts = {}) {
  if (!ctx || typeof ctx.reply !== 'function') {
    return await sendMessage(ctx, text, opts);
  }
  const sent = await ctx.reply(text, opts);
  const mid = extractMid(sent);
  if (mid && ctx.session) ctx.session.lastBotMid = mid;
  return sent;
}

export async function botEdit(ctx, text, opts = {}) {
  const callbackMid = ctx.updateType === 'message_callback' ? ctx.message?.body?.mid : null;
  const mid = callbackMid || (ctx.session ? ctx.session.lastBotMid : null);
  
  if (mid) {
    try {
      await ctx.api.editMessage(mid, { text, ...opts });
      if (ctx.session) ctx.session.lastBotMid = mid;
      return { body: { mid } };
    } catch (e) {
      logger.info('UTILS', 'Не удалось отредактировать сообщение:', e.message);
    }
  }
  return botReply(ctx, text, opts);
}

export async function sendLongMessage(chatId, text) {
  const MAX_LENGTH = 4096;
  for (let i = 0; i < text.length; i += MAX_LENGTH) {
    await sendMessage(chatId, text.substring(i, i + MAX_LENGTH));
  }
}

export function getMrsLink(login, password) {
  if (!login || !password) return null;
  return `${process.env.MRS_URL || 'https://mrs.kgsxa.ru'}/?login=${encodeURIComponent(login)}&password=${encodeURIComponent(password)}`;
}