import { Keyboard } from '@maxhub/max-bot-api';
import { logger } from '../logger.js';

export function getChatId(ctx) {
  return ctx.chat?.id ||
         ctx.update?.message?.recipient?.chat_id ||
         ctx.update?.callback_query?.message?.chat?.id ||
         ctx.update?.callback_query?.recipient?.chat_id;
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
    const { bot } = await import('../bot.js');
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

function normalizeButtons(buttons) {
  if (buttons && typeof buttons === 'object' && !Array.isArray(buttons)) {
    if (buttons.payload?.buttons) return buttons.payload.buttons;
    if (Array.isArray(buttons.buttons)) return buttons.buttons;
    throw new Error('Не удалось извлечь массив кнопок из объекта');
  }
  if (!Array.isArray(buttons)) throw new Error('buttons должен быть массивом');
  return buttons;
}

function buildKeyboard(buttons) {
  const arr = normalizeButtons(buttons);
  return Keyboard.inlineKeyboard(
    arr.map(row =>
      row.map(btn => {
        // Если у кнопки есть url – создаём ссылку, иначе callback
        if (btn.url) {
          return Keyboard.button.link(btn.text, btn.url);
        }
        return Keyboard.button.callback(btn.text, btn.payload);
      })
    )
  );
}

export async function sendMessageWithKeyboard(chatId, text, buttons) {
  const keyboard = buildKeyboard(buttons);
  return await sendMessage(chatId, text, { attachments: [keyboard] });
}

export async function sendMessageWithReplyKeyboard(chatId, text, buttons) {
  return await sendMessageWithKeyboard(chatId, text, buttons);
}

export async function editMessageWithKeyboard(chatId, messageId, text, buttons) {
  try {
    const { bot } = await import('./bot.js');
    const keyboard = buildKeyboard(buttons);
    return await bot.api.editMessage(messageId, text, { attachments: [keyboard] });
  } catch (e) {
    logger.error('UTILS', 'Ошибка редактирования:', e.message);
    try { await deleteMessage(chatId, messageId); } catch (err) {}
    return await sendMessageWithKeyboard(chatId, text, buttons);
  }
}

export async function sendLongMessage(chatId, text) {
  const MAX_LENGTH = 4096;
  for (let i = 0; i < text.length; i += MAX_LENGTH) {
    const chunk = text.substring(i, i + MAX_LENGTH);
    await sendMessage(chatId, chunk);
  }
}

// src/utils.js – добавить функцию
export function getMrsLink(login, password) {
  if (!login || !password) return null;
  const encodedLogin = encodeURIComponent(login);
  const encodedPassword = encodeURIComponent(password);
  const mrsBaseUrl = process.env.MRS_URL || 'https://mrs.kgsxa.ru';
  return `${mrsBaseUrl}/?login=${encodedLogin}&password=${encodedPassword}`;
}