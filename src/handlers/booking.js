// src/handlers/booking.js
import { getUserData, saveAppointment, isTimeSlotFree, getDb, getNextBotTicketFromDB } from '../database.js';
import { sendMessage, getUserId, editMessageWithKeyboard, getChatId, logQueueEvent } from '../utils.js';
import { Keyboard } from '@maxhub/max-bot-api';
import { sendMainMenu } from './menu.js';
import { getTimeKeyboard } from '../services/appointments.js';
import { logger } from '../logger.js';

const userState = new Map();

function getAvailableDates() {
  const dates = [];
  const today = new Date();
  for (let i = 0; i < 3; i++) {
    const d = new Date(today);
    d.setDate(today.getDate() + i);
    dates.push(d.toLocaleDateString('ru-RU'));
  }
  return dates;
}

function buildKeyboard(buttons) {
  return Keyboard.inlineKeyboard(
    buttons.map(row => row.map(btn => Keyboard.button.callback(btn.text, btn.payload)))
  );
}

function extractButtons(keyboardResult) {
  if (Array.isArray(keyboardResult)) return keyboardResult;
  if (keyboardResult?.payload?.buttons) return keyboardResult.payload.buttons;
  if (keyboardResult?.buttons) return keyboardResult.buttons;
  return [];
}

export function registerBookingHandlers(bot) {
  logger.info('BOOKING', 'Регистрируем обработчики');

  bot.command('slots', async (ctx) => {
    const userId = getUserId(ctx);
    const user = await getUserData(userId);
    if (!user || !user.dekant_authorized) return ctx.reply('❌ Сначала авторизуйтесь: /auth');
    userState.set(userId, { step: 'faculty' });
    const buttons = [
      [{ text: 'Экономический (2)', payload: JSON.stringify({ action: 'bookfac', faculty: '2' }) }],
      [{ text: 'Архитектурно-строительный (3)', payload: JSON.stringify({ action: 'bookfac', faculty: '3' }) }],
      [{ text: 'Агробизнеса (4)', payload: JSON.stringify({ action: 'bookfac', faculty: '4' }) }],
      [{ text: 'Ветеринарной медицины и зоотехнии (5)', payload: JSON.stringify({ action: 'bookfac', faculty: '5' }) }],
      [{ text: 'Инженерно-технологический (6)', payload: JSON.stringify({ action: 'bookfac', faculty: '6' }) }],
      [{ text: 'Электроэнергетический (7)', payload: JSON.stringify({ action: 'bookfac', faculty: '7' }) }],
      [{ text: 'Аспирантура (8)', payload: JSON.stringify({ action: 'bookfac', faculty: '8' }) }]
    ];
    ctx.reply('Выберите факультет:', { attachments: [buildKeyboard(buttons)] });
  });

  bot.action(/bookfac_(\d+)/, (ctx) => {
    const userId = getUserId(ctx);
    userState.set(userId, { ...userState.get(userId), step: 'course', faculty: ctx.match[1] });
    editMessageWithKeyboard(ctx.chat.id, ctx.message.message_id, 'Факультет выбран. Теперь выберите курс:', [
      [{ text: '1 курс', payload: JSON.stringify({ action: 'bookcourse', course: '1' }) }],
      [{ text: '2 курс', payload: JSON.stringify({ action: 'bookcourse', course: '2' }) }],
      [{ text: '3 курс', payload: JSON.stringify({ action: 'bookcourse', course: '3' }) }],
      [{ text: '4 курс', payload: JSON.stringify({ action: 'bookcourse', course: '4' }) }]
    ]);
    ctx.answerCallbackQuery();
  });

  bot.action(/bookcourse_(\d+)/, async (ctx) => {
    const userId = getUserId(ctx);
    userState.set(userId, { ...userState.get(userId), step: 'reason', course: ctx.match[1] });
    await editMessageWithKeyboard(ctx.chat.id, ctx.message.message_id, 'Выберите причину обращения:', [
      [{ text: '📝 Консультация', payload: JSON.stringify({ action: 'bookreason', reason: 'Консультация' }) }],
      [{ text: '📄 Заказать документ', payload: JSON.stringify({ action: 'bookdoc' }) }]
    ]);
    ctx.answerCallbackQuery();
  });

  bot.action(/bookreason_(.+)/, async (ctx) => {
    const userId = getUserId(ctx);
    const state = userState.get(userId);
    if (!state) return ctx.editMessageText('❌ Сессия устарела.');
    userState.set(userId, { ...state, step: 'date', reason: ctx.match[1] });
    await editMessageWithKeyboard(ctx.chat.id, ctx.message.message_id, 'Выберите дату:', getAvailableDates().map(date => [{ text: date, payload: JSON.stringify({ action: 'bookdate', date }) }]));
    ctx.answerCallbackQuery();
  });

  bot.action('bookdoc', async (ctx) => {
    const userId = getUserId(ctx);
    const state = userState.get(userId);
    if (!state) return ctx.editMessageText('❌ Сессия устарела.');
    userState.set(userId, { ...state, step: 'document' });
    await editMessageWithKeyboard(ctx.chat.id, ctx.message.message_id, 'Выберите документ:', [
      [{ text: 'Справка об обучении', payload: JSON.stringify({ action: 'bookdoc_select', doc: 'Справка об обучении' }) }],
      [{ text: 'Расширенная справка', payload: JSON.stringify({ action: 'bookdoc_select', doc: 'Расширенная справка об обучении' }) }],
    ]);
  });

  bot.action(/bookdoc_select_(.+)/, async (ctx) => {
    const userId = getUserId(ctx);
    const state = userState.get(userId);
    if (!state || !state.faculty) return ctx.editMessageText('❌ Сессия устарела.');
    state.date = new Date().toLocaleDateString('ru-RU');
    state.reason = `Заказ документа: ${ctx.match[1]}`;
    await finalizeBooking(ctx, userId, state, '', state.reason);
  });

  bot.action(/bookdate_(.+)/, async (ctx) => {
    const userId = getUserId(ctx);
    const state = userState.get(userId);
    if (!state || !state.reason) return ctx.editMessageText('❌ Сессия устарела.');
    userState.set(userId, { ...state, date: ctx.match[1] });
    
    if (state.reason.startsWith('Заказ документа')) {
      await finalizeBooking(ctx, userId, state, '', state.reason);
    } else {
      // Используем стандартную функцию, которая скрывает прошедшее время
      const timeKeyboardRaw = await getTimeKeyboard(ctx.match[1]);
      const timeKeyboard = extractButtons(timeKeyboardRaw);
      
      if (timeKeyboard.length === 0) {
        await ctx.reply('❌ На эту дату нет свободных слотов. Выберите другую дату.');
        const dates = getAvailableDates();
        await editMessageWithKeyboard(ctx.chat.id, ctx.message.message_id, 'Выберите дату:', dates.map(d => [{ text: d, payload: JSON.stringify({ action: 'bookdate', date: d }) }]));
      } else {
        await editMessageWithKeyboard(ctx.chat.id, ctx.message.message_id, `Выберите время на ${ctx.match[1]}:`, timeKeyboard);
      }
    }
    ctx.answerCallbackQuery();
  });

  bot.action(/booktime_(.+)/, async (ctx) => {
    const userId = getUserId(ctx);
    const state = userState.get(userId);
    if (!state || !state.date) return ctx.editMessageText('❌ Сессия устарела.');
    if (!(await isTimeSlotFree(state.date, ctx.match[1]))) {
      await ctx.editMessageText('❌ Время только что заняли.');
      userState.delete(userId);
      return;
    }
    await finalizeBooking(ctx, userId, state, ctx.match[1], state.reason);
  });

  async function finalizeBooking(ctx, userId, state, time, reason) {
    const user = await getUserData(userId);
    const userName = user?.full_name || user?.name || `Пользователь ${userId}`;
    const date = state.date;
    const status = reason.startsWith('Заказ документа') ? 'принято' : undefined;

    if (status === 'принято') {
      await saveAppointment({ date, time, userName, faculty: state.faculty, course: state.course, userId, timestamp: Date.now(), source: 'bot', reason, status });
      await ctx.editMessageText(`✅ Заказ документа оформлен!\n\n📅 Дата: ${date}\n👤 Имя: ${userName}\n🎯 ${reason}\n🏛️ Факультет: ${state.faculty}\n📘 Курс: ${state.course}`);
      if (process.env.DEAN_CHAT_ID) await sendMessage(process.env.DEAN_CHAT_ID, `📌 Заказ документа\n👤 ${userName}\n📅 ${date}\n📄 ${reason}`);
      userState.delete(userId);
      const chatId = getChatId(ctx);
      if (chatId) await sendMainMenu(chatId, ctx);
      return;
    }

    const db = getDb();
    let windowId = null;
    try {
      const settings = await db.all('SELECT window_id, faculties FROM window_settings');
      for (const row of settings) {
        if (JSON.parse(row.faculties).includes(state.faculty)) { windowId = row.window_id; break; }
      }
    } catch(e) {}
    if (!windowId) windowId = { '2': 1, '3': 1, '4': 2, '5': 2, '6': 2, '7': 3, '8': 3 }[state.faculty] || 1;

    const ticketNumber = await getNextBotTicketFromDB();
    await saveAppointment({ date, time, userName, faculty: state.faculty, course: state.course, userId, timestamp: Date.now(), source: 'bot', reason });
    const row = await db.get('SELECT last_insert_rowid() as id');

    await db.run(
      `INSERT INTO queue (number, faculty_id, status, created_at, window_id, appointment_id) VALUES (?, ?, 'waiting', datetime('now'), ?, ?)`,
      ticketNumber, state.faculty, windowId, row.id
    );

    logQueueEvent(`добавлен в очередь ${ticketNumber} (бот, /slots)`);

    await ctx.editMessageText(`✅ Вы записаны!\n\n📅 Дата: ${date}\n⏰ Время: ${time}\n👤 Имя: ${userName}\n🎫 Ваш талон: ${ticketNumber}\nОкно: ${windowId}\n🎯 Причина: ${reason}`);
    
    if (process.env.DEAN_CHAT_ID) {
      try { await sendMessage(process.env.DEAN_CHAT_ID, `📌 Запись через бота\n🎫 Талон: ${ticketNumber}\n👤 ${userName}\nДата: ${date}\nВремя: ${time}\nПричина: ${reason}`); } catch (e) {}
    }
    userState.delete(userId);
    const chatId = getChatId(ctx);
    if (chatId) await sendMainMenu(chatId, ctx);
  }
}