// src/handlers/menu.js – полная версия с поддержкой env-админов и редактирования
import { botEdit, sendMessageWithKeyboard, deleteMessage, getChatId, getUserId, buildKeyboard  } from '../utils.js';
import { getDb } from '../database.js';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { getMrsLink } from '../utils.js';
import { isEnvAdmin } from '../core/permissions.js';

export async function sendMainMenu(chatId, ctx) {
  let userId = null;
  let mrsLink = null;

  try {
    const db = getDb();
    const user = await db.get(
      'SELECT user_id, mrs_login, mrs_password FROM users WHERE chat_id = ?',
      chatId
    );
    if (user) {
      userId = user.user_id;
      if (user.mrs_login && user.mrs_password) {
        mrsLink = getMrsLink(user.mrs_login, user.mrs_password);
        logger.info('MENU', `Ссылка МРС сформирована для chat_id ${chatId}`);
      } else {
        logger.warn('MENU', `Нет данных МРС для chat_id ${chatId}`);
      }
    } else {
      logger.warn('MENU', `Пользователь с chat_id ${chatId} не найден в БД`);
    }
  } catch (e) {
    logger.error('MENU', 'Ошибка получения данных пользователя:', e.message);
  }

  let role = 'student';
  let isAuth = false;

  if (userId) {
    try {
      const db = getDb();
      const row = await db.get(
        'SELECT role, dekant_authorized FROM users WHERE user_id = ?',
        userId
      );
      if (row) {
        role = row.role || 'student';
        isAuth = !!row.dekant_authorized;
        logger.info('MENU', `Роль пользователя ${userId}: ${role}, авторизован: ${isAuth}`);
      } else {
        logger.warn('MENU', `Пользователь ${userId} не найден в БД, используется роль student`);
      }
    } catch (e) {
      logger.error('MENU', 'Ошибка чтения роли:', e.message);
    }
  }

  const isDean = userId && String(userId) === String(config.deanChatId);
  const isAdmin = (role === 'admin') || (userId && isEnvAdmin(userId));
  const isCurator = role === 'curator';

  const buttons = [];

  // Расписание: сразу сегодня + полное меню периодов
  buttons.push([
    { text: '📅 На сегодня', payload: JSON.stringify({ action: 'schedule_today' }) },
    { text: '🗓 Расписание', payload: JSON.stringify({ action: 'main_schedule' }) }
  ]);
  buttons.push([{ text: '📝 Запись в деканат', payload: JSON.stringify({ action: 'dean_booking' }) }]);
  buttons.push([{ text: '👤 Профиль', payload: JSON.stringify({ action: 'main_profile' }) }]);

  // Миниапп АкадемКоины (если в env задан URL)


  buttons.push([{ text: '📝 Сообщить об ошибке', payload: JSON.stringify({ action: 'report_error' }) }]);

  if (mrsLink) {
    buttons.push([{ text: '🌐 Перейти в МРС', url: mrsLink }]);
  }

  if (isCurator || isAdmin || isDean) {
    buttons.push([{ text: '📢 Рассылка студентам', payload: JSON.stringify({ action: 'curator_send' }) }]);
  }

  if (isDean || isAdmin) {
    buttons.push([{ text: '🏢 Деканат', payload: JSON.stringify({ action: 'dean_menu' }) }]);
  }

  if (isAdmin) {
    buttons.push([{ text: '🛠 Администрирование', payload: JSON.stringify({ action: 'dean_menu' }) }]);
  }

  if (ctx) {
    await botEdit(ctx, '📋 Главное меню', { attachments: [buildKeyboard(buttons)] });
  } else {
    await sendMessageWithKeyboard(chatId, '📋 Главное меню', buttons);
  }
  logger.debug('MENU', `Отправлено меню для роли: ${role}, isAdmin=${isAdmin}, isDean=${isDean}`);
}

export async function sendDeanMenu(chatId, ctx) {
  let isDekanatMode = false;
  const userId = getUserId(ctx);
  if (userId) {
    try {
      const db = getDb();
      const row = await db.get(
        'SELECT dekanat_mode FROM users WHERE user_id = ?',
        userId
      );
      if (row && row.dekanat_mode === 1) {
        isDekanatMode = true;
      }
    } catch (e) {
      logger.error('MENU', 'Ошибка проверки dekanat_mode:', e.message);
    }
  }

  const buttons = [
    [{ text: '🗓 Записи на приём', payload: JSON.stringify({ action: 'dean_appointments' }) }],
    [{ text: '📢 Рассылка по группе', payload: JSON.stringify({ action: 'dean_broadcast' }) }],
    [{ text: '📢 Рассылка по факультету', payload: JSON.stringify({ action: 'dean_broadcast_faculty' }) }],
    [{ text: '📄 Заказанные справки', payload: JSON.stringify({ action: 'dean_documents' }) }]
  ];

  if (isDekanatMode) {
    buttons.push([{
      text: '🔙 Вернуться в обычное меню',
      payload: JSON.stringify({ action: 'dekanat_mode_off' })
    }]);
  } else {
    buttons.push([{
      text: '🔙 Назад',
      payload: JSON.stringify({ action: 'back_to_main' })
    }]);
  }

  if (ctx) {
    await botEdit(ctx, '🛠 Меню деканата', { attachments: [buildKeyboard(buttons)] });
  } else {
    await sendMessageWithKeyboard(chatId, '🛠 Меню деканата', buttons);
  }
}

export async function backToMainMenu(chatId, messageId, ctx) {
  const userId = getUserId(ctx);
  if (userId) {
    try {
      const db = getDb();
      const row = await db.get(
        'SELECT dekanat_mode FROM users WHERE user_id = ?',
        userId
      );
      if (row && row.dekanat_mode === 1) {
        await sendDeanMenu(chatId, ctx);
        return;
      }
    } catch (e) {
      logger.error('MENU', 'Ошибка проверки dekanat_mode в backToMainMenu:', e.message);
    }
  }
  await sendMainMenu(chatId, ctx);
}
