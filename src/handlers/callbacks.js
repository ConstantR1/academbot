
// src/handlers/callbacks.js
import { config } from '../config.js';
import { backToMainMenu, sendMainMenu, sendDeanMenu } from './menu.js';
import { 
  botEdit, getChatId, getUserId, answerCallback, sendLongMessage, 
  sendMessage, sendMessageToUser, logQueueEvent, sendMessageWithKeyboard, 
  buildKeyboard 
} from '../utils.js';
import { 
  getUserData, updateUserData, getStudentsByGroup, addAnonymousQuestion, 
  getUnansweredQuestions, answerQuestion, getDb, addScheduleReport, 
  setAppointmentReady, saveAppointment, isTimeSlotFree, getNextBotTicketFromDB 
} from '../database.js';
import { groups, faculties, teachers, teachersByLetter } from '../services/groups.js';
import { fetchScheduleData, formatScheduleByPeriod, formatTeacherSchedule } from '../services/schedule.js';
import { completeQuestRemote } from '../utils/questHook.js';
import { buildFacultyGroupKeyboard, getMainFacultyList } from '../keyboards/faculties.js';
import { buildStudentsKeyboard } from '../keyboards/deanery.js';
import { buildTeachersByLetterKeyboard, getTeachersLettersKeyboard } from '../keyboards/teachers.js';
import { buildCustomGroupKeyboard } from '../keyboards/custom.js';
import { getFarmGroups, getSpo911Groups } from '../keyboards/filters.js';
import { getDatesKeyboard, getTimeKeyboard, getUpcomingAppointments } from '../services/appointments.js';
import { userState, sendTemp, deanBroadcastTemp, deanBookingTemp, userGroupChoice } from '../store.js';
import { logger } from '../logger.js';
import { Keyboard } from '@maxhub/max-bot-api';

async function getWindowIdForFaculty(facultyId) {
  const db = getDb();
  try {
    const settings = await db.all('SELECT window_id, faculties FROM window_settings');
    for (const row of settings) {
      const faculties = JSON.parse(row.faculties);
      if (faculties.includes(facultyId)) return row.window_id;
    }
  } catch (e) {
    logger.error('CALLBACKS', 'Ошибка получения настроек окон:', e.message);
  }
  const fallbackMap = { '2': 1, '3': 1, '4': 2, '5': 2, '6': 2, '7': 3, '8': 3 };
  return fallbackMap[facultyId] || null;
}

const RESTRICTED_ACTIONS = [
  'curator_send', 'dean_broadcast', 'dean_broadcast_faculty',
  'dean_select_faculty_broadcast', 'quick_booking', 'student_selected',
  'broadcast_all', 'student_page', 'answer_question',
];

async function checkAccess(userId, action) {
  if (!userId) return false;
  const isDean = userId && String(userId).trim() === String(config.deanChatId || '').trim();
  if (isDean) return true;
  const user = await getUserData(userId);
  const role = user?.role || 'student';
  if (role === 'admin') return true;
  return !RESTRICTED_ACTIONS.includes(action) || role === 'curator';
}

function extractButtons(keyboardResult) {
  if (Array.isArray(keyboardResult)) return keyboardResult;
  if (keyboardResult?.payload?.buttons) return keyboardResult.payload.buttons;
  if (keyboardResult?.buttons) return keyboardResult.buttons;
  return [];
}

export function registerCallbacks(bot) {
  bot.on('message_created', async (ctx, next) => {
    const chatId = getChatId(ctx);
    if (!chatId) return next();
    if (userState.get(chatId) !== 'awaiting_error_report') return next();

    const text = ctx.message?.body?.text;
    if (!text) return next();

    const userId = getUserId(ctx) || ctx.update.message?.sender?.user_id;
    const now = new Date();
    const date = now.toLocaleDateString('ru-RU');
    await addScheduleReport(userId, 'общая', date, 'сообщение об ошибке', text);
    userState.delete(chatId);

    if (config.deanChatId) {
      try {
        const reporterName = (await getUserData(userId))?.full_name || 'Пользователь';
        await sendMessageToUser(config.deanChatId, `🐛 *Новое сообщение об ошибке*\n👤 От: ${reporterName} (ID: ${userId})\n📅 Дата: ${date}\n💬 Сообщение: ${text}`);
      } catch (e) {
        logger.error('CALLBACKS', 'Не удалось отправить уведомление об ошибке в деканат', e.message);
      }
    }
    ctx.reply('✅ Спасибо! Ваше сообщение принято.');
    return next();
  });

  logger.info('CALLBACKS', 'Регистрируем обработчик message_callback');

  bot.on('message_callback', async (ctx) => {
    try {
      const callback = ctx.update.callback;
      if (!callback) return;

      const chatId = ctx.update.message?.recipient?.chat_id;
      const messageId = ctx.update.message?.body?.mid;
      if (!chatId || !messageId) return;

      const payload = JSON.parse(callback.payload);
      const userId = callback.user?.user_id || ctx.update.message?.sender?.user_id;

      let role = 'student';
      if (userId) {
        const u = await getUserData(userId);
        role = u?.role || 'student';
      }

      if (userId && RESTRICTED_ACTIONS.includes(payload.action)) {
        const allowed = await checkAccess(userId, payload.action);
        if (!allowed) {
          await botEdit(ctx, '❌ Недостаточно прав для этого действия.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          return;
        }
      }

      await answerCallback(callback.callback_id);

      // ========== ГЛАВНОЕ МЕНЮ ==========
      if (payload.action === 'main_schedule') {
        const scheduleChoiceKeyboard = [
          [{ text: '📅 Сегодня', payload: JSON.stringify({ action: 'schedule_today' }) }],
          [{ text: '📚 Моя группа', payload: JSON.stringify({ action: 'schedule_group' }) }],
          [{ text: '👨‍🏫 Преподаватели', payload: JSON.stringify({ action: 'schedule_teachers' }) }],
          [{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]
        ];
        await botEdit(ctx, 'Выберите, чьё расписание хотите посмотреть:', { attachments: [buildKeyboard(scheduleChoiceKeyboard)] });
      }
      else if (payload.action === 'schedule_group') {
        const userId = callback.user?.user_id || ctx.update.message?.sender?.user_id;
        if (!userId) return;
        const userData = await getUserData(userId);
        if (userData && userData.group && userData.group.trim() !== '') {
          if (!userGroupChoice.has(chatId)) {
            const group = groups.find(g => g.name === userData.group);
            if (group) userGroupChoice.set(chatId, { name: group.name, url: group.url, type: 'group' });
          }
          const periodKeyboard = [
            [
              { text: 'Сегодня', payload: JSON.stringify({ action: 'show_schedule', period: 'today' }) },
              { text: 'Завтра', payload: JSON.stringify({ action: 'show_schedule', period: 'tomorrow' }) },
              { text: 'Неделя', payload: JSON.stringify({ action: 'show_schedule', period: 'week' }) }
            ],
            [{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]
          ];
          await botEdit(ctx, '🗓 На какой день показать расписание?', { attachments: [buildKeyboard(periodKeyboard)] });
        } else {
          const profilePromptKeyboard = [
            [{ text: '👤 Перейти в профиль', payload: JSON.stringify({ action: 'main_profile' }) }]
          ];
          await botEdit(ctx, '❌ Группа не выбрана. Пожалуйста, выберите группу в профиле.', { attachments: [buildKeyboard(profilePromptKeyboard)] });
        }
      }
      else if (payload.action === 'schedule_teachers') {
        const lettersKeyboard = getTeachersLettersKeyboard();
        await botEdit(ctx, '📇 Выберите первую букву фамилии преподавателя:', { attachments: [buildKeyboard(extractButtons(lettersKeyboard))] });
      }
      else if (payload.action === 'main_contact') {
        const userId = callback.user?.user_id || ctx.update.message?.sender?.user_id;
        if (!userId) return;
        const userData = await getUserData(userId);
        if (!userData || !userData.login) {
          await botEdit(ctx, '❌ Сначала необходимо авторизоваться через /auth', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          return;
        }
        userState.set(chatId, 'awaiting_recipient_login');
        sendTemp.set(chatId, { menuMessageId: messageId });
        await botEdit(ctx, '👤 Введите логин получателя:', {
          attachments: [buildKeyboard([[{ text: '🔙 Отмена', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
        });
      }
      else if (payload.action === 'main_profile') {
        const userId = callback.user?.user_id || ctx.update.message?.sender?.user_id;
        if (!userId) return;
        const userData = await getUserData(userId);
        const name = userData?.full_name || userData?.name || 'Не указано';
        const group = userData?.group || 'не выбрана';
        const isAuth = userData?.dekant_authorized ? '✅ да' : '❌ нет';
        const roleMap = { admin: '👑 Администратор', curator: '👥 Куратор', student: '🎓 Студент' };
        const roleText = roleMap[userData?.role] || userData?.role || 'Неизвестно';
        const profileText = `👤 *Ваш профиль*\n\n🆔 User ID: \`${userId}\`\n👤 Имя: ${name}\n📚 Группа: ${group}\n🔑 Авторизован: ${isAuth}\n👤 Роль: ${roleText}\n\nЭтот ID можно использовать в мини-приложении.`;
        const profileKeyboard = [
          [{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) },
           { text: '✏️ Изменить данные', payload: JSON.stringify({ action: 'change_group' }) }]
        ];
        await botEdit(ctx, profileText, { attachments: [buildKeyboard(profileKeyboard)] });
      }
      // ========== МЕНЮ ДЕКАНАТА ==========
      else if (payload.action === 'dean_menu') {
        await sendDeanMenu(chatId, ctx);
      }
      // ========== АКТИВНЫЕ ЗАКАЗЫ СПРАВОК ==========
      else if (payload.action === 'dean_documents') {
        const db = getDb();
        const documents = await db.all("SELECT * FROM appointments WHERE reason LIKE 'Заказ документа%' AND is_ready = 0 ORDER BY date DESC, id DESC");
        if (documents.length === 0) {
          await botEdit(ctx, '📭 Нет активных заказов справок.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
          });
        } else {
          let text = '📄 *Активные заказы справок:*\n\n';
          const buttons = [];
          documents.forEach(doc => {
            const statusText = doc.status || 'в обработке';
            text += `🆔 ${doc.id} | 📅 ${doc.date} | 👤 ${doc.user_name} | 📄 ${doc.reason} | Статус: ${statusText}`;
            if (doc.date_issued) text += ` | Выдана: ${doc.date_issued}`;
            text += '\n';
            buttons.push([{ text: `✅ Готово (${doc.id})`, payload: JSON.stringify({ action: 'document_ready', appointment_id: doc.id }) }]);
          });
          buttons.push([{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]);
          await botEdit(ctx, text, { attachments: [buildKeyboard(buttons)] });
        }
      }
      // ========== РАССЫЛКА ПО ГРУППЕ (ДЕКАНАТ) ==========
      else if (payload.action === 'dean_broadcast') {
        const userId = callback.user?.user_id || ctx.update.message?.sender?.user_id;
        const isDean = userId && String(userId) === String(config.deanChatId);
        if (!(role === 'admin' || role === 'curator' || isDean)) {
          await botEdit(ctx, '❌ Недостаточно прав для рассылки.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
          });
          return;
        }
        deanBroadcastTemp.set(chatId, { botMessageId: messageId });
        userState.set(chatId, 'dean_awaiting_group');
        await botEdit(ctx, '👥 Введите название группы для рассылки (например, 811):', {
          attachments: [buildKeyboard([[{ text: '🔙 Отмена', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
        });
      }
      else if (payload.action === 'dean_broadcast_faculty') {
        const userId = callback.user?.user_id || ctx.update.message?.sender?.user_id;
        const isDean = userId && String(userId) === String(config.deanChatId);
        if (!(role === 'admin' || role === 'curator' || isDean)) {
          await botEdit(ctx, '❌ Недостаточно прав для рассылки.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
          });
          return;
        }
        const mainFaculties = getMainFacultyList();
        const facultyButtons = mainFaculties.map(facId => ([{
          text: faculties[facId].name,
          payload: JSON.stringify({ action: 'dean_select_faculty_broadcast', faculty: facId })
        }]));
        facultyButtons.push([{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]);
        await botEdit(ctx, '🎓 Выберите факультет для рассылки:', { attachments: [buildKeyboard(facultyButtons)] });
      }
      else if (payload.action === 'dean_select_faculty_broadcast') {
        const userId = callback.user?.user_id || ctx.update.message?.sender?.user_id;
        const isDean = userId && String(userId) === String(config.deanChatId);
        if (!(role === 'admin' || role === 'curator' || isDean)) {
          await botEdit(ctx, '❌ Недостаточно прав для рассылки.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
          });
          return;
        }
        const facultyId = payload.faculty;
        deanBroadcastTemp.set(chatId, { faculty: facultyId, type: 'faculty' });
        userState.set(chatId, 'dean_awaiting_faculty_broadcast_text');
        await botEdit(ctx, '💬 Введите текст сообщения для рассылки студентам этого факультета:', {
          attachments: [buildKeyboard([[{ text: '🔙 Отмена', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
        });
      }
      else if (payload.action === 'dean_appointments') {
        const upcoming = await getUpcomingAppointments(72);
        const backBtn = [[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]];
        if (upcoming.length === 0) {
          await botEdit(ctx, '📭 На ближайшие три дня записей нет.', { attachments: [buildKeyboard(backBtn)] });
        } else {
          let text = '📋 *Записи на ближайшие три дня:*\n\n';
          upcoming.forEach(a => { text += `📅 ${a.date} — ${a.user_name} — ${a.time}\n`; });
          await botEdit(ctx, text, { attachments: [buildKeyboard(backBtn)] });
        }
      }
      // ========== РАССЫЛКА СТУДЕНТАМ (из главного меню) ==========
      else if (payload.action === 'curator_send') {
        const userId = callback.user?.user_id || ctx.update.message?.sender?.user_id;
        if (!userId) return;
        const userData = await getUserData(userId);
        if (!userData) {
          await botEdit(ctx, '❌ Вы не авторизованы.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          return;
        }
        const isDean = userId && String(userId) === String(config.deanChatId);

        if (role === 'admin') {
          deanBroadcastTemp.set(chatId, { botMessageId: messageId });
          userState.set(chatId, 'dean_awaiting_group');
          await botEdit(ctx, '👥 Введите название группы для рассылки (например, 811):', {
            attachments: [buildKeyboard([[{ text: '🔙 Отмена', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          return;
        }

        if (role === 'curator' || userData.curator || isDean) {
          if (isDean && !userData.group) {
            deanBroadcastTemp.set(chatId, { botMessageId: messageId });
            userState.set(chatId, 'dean_awaiting_group');
            await botEdit(ctx, '👥 Введите название группы для рассылки (например, 811):', {
              attachments: [buildKeyboard([[{ text: '🔙 Отмена', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
            });
            return;
          }
          if (!userData.group) {
            await botEdit(ctx, '❌ У вас не выбрана группа. Сначала выберите группу через профиль.', {
              attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
            });
            return;
          }
          sendTemp.set(chatId, { group: userData.group });
          userState.set(chatId, 'curator_awaiting_message');
          await botEdit(ctx, '💬 Введите сообщение для студентов вашей группы:', {
            attachments: [buildKeyboard([[{ text: '🔙 Отмена', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          return;
        }
        await botEdit(ctx, '❌ У вас нет прав для рассылки.', {
          attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
        });
      }
      // ========== ОТВЕТ НА АНОНИМНЫЙ ВОПРОС ==========
      else if (payload.action === 'answer_question') {
        userState.set(chatId, `answering_question_${payload.questionId}`);
        await botEdit(ctx, `💬 Введите текст ответа на вопрос ID ${payload.questionId}:`, {
          attachments: [buildKeyboard([[{ text: '🔙 Отмена', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
        });
      }
      // ========== ЗАПИСЬ В ДЕКАНАТ ==========
      else if (payload.action === 'dean_booking') {
        const reasonButtons = [
          [
            { text: '📝 Консультация', payload: JSON.stringify({ action: 'reason_selected', reason: 'Консультация' }) },
            { text: '📄 Заказать документ', payload: JSON.stringify({ action: 'order_document_list' }) }
          ],
          [{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]
        ];
        await botEdit(ctx, '🎯 Выберите причину обращения:', { attachments: [buildKeyboard(reasonButtons)] });
      }
      else if (payload.action === 'reason_selected') {
        deanBookingTemp.set(chatId, { reason: payload.reason });
        await botEdit(ctx, '📅 Выберите дату:', { attachments: [buildKeyboard(extractButtons(getDatesKeyboard()))] });
      }
      else if (payload.action === 'order_document_list') {
        const docButtons = [
          [{ text: 'Справка об обучении', payload: JSON.stringify({ action: 'document_selected', doc: 'Справка об обучении' }) }],
          [{ text: 'Расширенная справка об обучении', payload: JSON.stringify({ action: 'document_selected', doc: 'Расширенная справка об обучении' }) }],
          [{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]
        ];
        await botEdit(ctx, '📄 Выберите документ:', { attachments: [buildKeyboard(docButtons)] });
      }
      else if (payload.action === 'document_selected') {
        const doc = payload.doc;
        const reason = `Заказ документа: ${doc}`;
        const today = new Date().toLocaleDateString('ru-RU');
        const user = callback.user || ctx.update.message.sender;
        const userId = user.user_id;
        const userData = await getUserData(userId);
        const userName = userData?.full_name || userData?.name || 'Неизвестный';

        await saveAppointment({ date: today, time: '', userName, userId, timestamp: Date.now(), reason, status: 'принято' });
        const db = getDb();
        const row = await db.get('SELECT last_insert_rowid() as id');

        if (config.deanChatId) {
          try {
            const msgText = `📌 Заказ документа\n👤 ${userName}\n📅 ${today}\n📄 ${reason}`;
            const keyboard = Keyboard.inlineKeyboard([[ Keyboard.button.callback('✅ Готово', JSON.stringify({ action: 'document_ready', appointment_id: row.id })) ]]);
            await bot.api.sendMessageToUser(config.deanChatId, msgText, { attachments: [keyboard] });
          } catch (e) {}
        }
        await botEdit(ctx, `✅ Заказ документа оформлен.\nПричина: ${reason}`, {
          attachments: [buildKeyboard([[{ text: '🔙 В меню', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
        });
        deanBookingTemp.delete(chatId);
      }
      else if (payload.action === 'select_date') {
        const selectedDate = payload.date;
        const bookingData = deanBookingTemp.get(chatId);
        if (!bookingData || !bookingData.reason) {
          await botEdit(ctx, '❌ Ошибка: причина не выбрана. Начните заново.', {
            attachments: [buildKeyboard([[{ text: '🔙 В меню', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          deanBookingTemp.delete(chatId);
          return;
        }
        deanBookingTemp.set(chatId, { ...bookingData, date: selectedDate });
        if (bookingData.reason.startsWith('Заказ документа')) {
          const user = callback.user || ctx.update.message.sender;
          const userId = user.user_id;
          const userData = await getUserData(userId);
          const userName = userData?.full_name || userData?.name || 'Неизвестный';

          await saveAppointment({ date: selectedDate, time: '', userName, userId, timestamp: Date.now(), reason: bookingData.reason, status: 'принято' });
          const db = getDb();
          const row = await db.get('SELECT last_insert_rowid() as id');
          if (config.deanChatId) {
            try {
              const msgText = `📌 Заказ документа\n👤 ${userName}\n📅 ${selectedDate}\n📄 ${bookingData.reason}`;
              const keyboard = Keyboard.inlineKeyboard([[ Keyboard.button.callback('✅ Готово', JSON.stringify({ action: 'document_ready', appointment_id: row.id })) ]]);
              await bot.api.sendMessageToUser(config.deanChatId, msgText, { attachments: [keyboard] });
            } catch (e) {}
          }
          await botEdit(ctx, `✅ Заказ документа оформлен на ${selectedDate}.\nПричина: ${bookingData.reason}`, {
            attachments: [buildKeyboard([[{ text: '🔙 В меню', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          deanBookingTemp.delete(chatId);
        } else {
          const timeKeyboardRaw = await getTimeKeyboard(selectedDate);
          const timeKeyboard = extractButtons(timeKeyboardRaw);
          if (timeKeyboard.length === 0) {
            await botEdit(ctx, '❌ На эту дату все время уже занято или прошло. Выберите другую дату.', {
              attachments: [buildKeyboard(extractButtons(getDatesKeyboard()))]
            });
          } else {
            await botEdit(ctx, `🕐 Выберите время для записи на ${selectedDate}:`, { attachments: [buildKeyboard(timeKeyboard)] });
          }
        }
      }
      else if (payload.action === 'select_time') {
        const selectedTime = payload.time;
        const bookingData = deanBookingTemp.get(chatId);
        if (!bookingData || !bookingData.date || !bookingData.reason) {
          await botEdit(ctx, '❌ Ошибка: данные неполные. Начните заново.', {
            attachments: [buildKeyboard([[{ text: '🔙 В меню', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          deanBookingTemp.delete(chatId);
          return;
        }
        const selectedDate = bookingData.date;
        const free = await isTimeSlotFree(selectedDate, selectedTime);
        if (!free) {
          const timeKeyboard = extractButtons(await getTimeKeyboard(selectedDate));
          if (timeKeyboard.length === 0) {
            await botEdit(ctx, '❌ На эту дату больше нет свободного времени. Выберите другую дату.', {
              attachments: [buildKeyboard(extractButtons(getDatesKeyboard()))]
            });
          } else {
            await botEdit(ctx, '❌ Это время уже занято. Пожалуйста, выберите другое.', { attachments: [buildKeyboard(timeKeyboard)] });
          }
          return;
        }

        const user = callback.user || ctx.update.message.sender;
        const userId = user.user_id;
        const userData = await getUserData(userId);
        const userName = userData?.full_name || userData?.name || 'Неизвестный';
        const facultyId = userData?.faculty_id || '2'; 
        const course = userData?.course || '1';

        const db = getDb();
        const windowId = await getWindowIdForFaculty(facultyId);
        const ticketNumber = await getNextBotTicketFromDB();

        await saveAppointment({
          date: selectedDate, time: selectedTime, userName, faculty: facultyId, course: course,
          userId, timestamp: Date.now(), reason: bookingData.reason, source: 'bot'
        });
        const row = await db.get('SELECT last_insert_rowid() as id');

        if (windowId) {
          await db.run(`INSERT INTO queue (number, faculty_id, status, created_at, window_id, appointment_id) VALUES (?, ?, 'waiting', datetime('now'), ?, ?)`, ticketNumber, facultyId, windowId, row.id);
          logQueueEvent(`добавлен в очередь ${ticketNumber} (бот)`);
        }

        if (config.deanChatId) {
          try { await sendMessageToUser(config.deanChatId, `📌 Запись на приём (бот)\n🎫 Талон: ${ticketNumber}\n👤 ${userName}\nДата: ${selectedDate}\nВремя: ${selectedTime}\nПричина: ${bookingData.reason}`); } catch (e) {}
        }
        await botEdit(ctx, `✅ Вы записаны в деканат на ${selectedDate} в ${selectedTime}.\n🎫 Ваш талон: *${ticketNumber}*\nПожалуйста, подойдите к окну *${windowId}* в назначенное время.\nПричина: ${bookingData.reason}`, {
          attachments: [buildKeyboard([[{ text: '🔙 В меню', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
        });
        deanBookingTemp.delete(chatId);
      }
      else if (payload.action === 'cancel_booking') {
        deanBookingTemp.delete(chatId);
        await backToMainMenu(chatId, messageId, ctx);
      }
      // ========== НАВИГАЦИЯ ==========
      else if (payload.action === 'back_to_main') {
        await backToMainMenu(chatId, messageId, ctx);
      }
      else if (payload.action === 'change_group') {
        const mainFaculties = getMainFacultyList();
        const facultyButtons = mainFaculties.map(facId => ([{
          text: faculties[facId].name, payload: JSON.stringify({ action: 'faculty', faculty: facId })
        }]));
        facultyButtons.push([{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]);
        await botEdit(ctx, '🎓 Выберите факультет:', { attachments: [buildKeyboard(facultyButtons)] });
      }
      else if (payload.action === 'faculty') {
        const facultyId = payload.faculty;
        if (!faculties[facultyId]) {
          await botEdit(ctx, '❌ Факультет не найден.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          return;
        }
        if (facultyId === 'other') {
          const otherMenuKeyboard = [
            [{ text: '🌾 Школа фермерства', payload: JSON.stringify({ action: 'show_farm' }) }, { text: '📟 911 ПО', payload: JSON.stringify({ action: 'show_spo911' }) }],
            [{ text: '👨‍🏫 Преподаватели', payload: JSON.stringify({ action: 'teachers_letters' }) }],
            [{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_faculties' }) }]
          ];
          await botEdit(ctx, 'Выберите категорию:', { attachments: [buildKeyboard(otherMenuKeyboard)] });
        } else {
          const keyboard = buildFacultyGroupKeyboard(1, facultyId);
          await botEdit(ctx, `📚 Группы факультета ${faculties[facultyId].name}:`, { attachments: [buildKeyboard(extractButtons(keyboard))] });
        }
      }
      else if (payload.action === 'show_farm') {
        const farmGroups = getFarmGroups();
        if (farmGroups.length === 0) {
          await botEdit(ctx, '❌ Группы не найдены.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_other_menu' }) }]])]
          });
          return;
        }
        const keyboard = buildCustomGroupKeyboard(farmGroups, 1, 'back_to_other_menu');
        await botEdit(ctx, '🌾 Группы Школы фермерства:', { attachments: [buildKeyboard(extractButtons(keyboard))] });
      }
      else if (payload.action === 'show_spo911') {
        const spoGroups = getSpo911Groups();
        if (spoGroups.length === 0) {
          await botEdit(ctx, '❌ Группы не найдены.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_other_menu' }) }]])]
          });
          return;
        }
        const keyboard = buildCustomGroupKeyboard(spoGroups, 1, 'back_to_other_menu');
        await botEdit(ctx, '📟 Группы 911 ПО:', { attachments: [buildKeyboard(extractButtons(keyboard))] });
      }
      else if (payload.action === 'back_to_other_menu') {
        const otherMenuKeyboard = [
          [{ text: '🌾 Школа фермерства', payload: JSON.stringify({ action: 'show_farm' }) }, { text: '📟 911 ПО', payload: JSON.stringify({ action: 'show_spo911' }) }],
          [{ text: '👨‍🏫 Преподаватели', payload: JSON.stringify({ action: 'teachers_letters' }) }],
          [{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_faculties' }) }]
        ];
        await botEdit(ctx, 'Выберите категорию:', { attachments: [buildKeyboard(otherMenuKeyboard)] });
      }
      else if (payload.action === 'teachers_letters') {
        const lettersKeyboard = getTeachersLettersKeyboard();
        await botEdit(ctx, '📇 Выберите первую букву фамилии преподавателя:', { attachments: [buildKeyboard(extractButtons(lettersKeyboard))] });
      }
      else if (payload.action === 'teachers_by_letter') {
        const letter = payload.letter;
        if (!teachersByLetter[letter]) return;
        const keyboard = buildTeachersByLetterKeyboard(1, letter);
        await botEdit(ctx, `👨‍🏫 Преподаватели на букву "${letter}":`, { attachments: [buildKeyboard(extractButtons(keyboard))] });
      }
      else if (payload.action === 'teachers_page') {
        const letter = payload.letter;
        const newPage = payload.page;
        const totalPages = Math.ceil((teachersByLetter[letter]?.length || 0) / 9);
        if (newPage >= 1 && newPage <= totalPages) {
          const keyboard = buildTeachersByLetterKeyboard(newPage, letter);
          await botEdit(ctx, `👨‍🏫 Преподаватели на букву "${letter}":`, { attachments: [buildKeyboard(extractButtons(keyboard))] });
        }
      }
      else if (payload.action === 'teacher_selected') {
        const teacher = teachers[payload.index];
        if (!teacher) return;
        userGroupChoice.set(chatId, { name: teacher.name, url: teacher.url, type: 'teacher' });
        const periodKeyboard = [
          [{ text: 'Сегодня', payload: JSON.stringify({ action: 'show_schedule', period: 'today' }) }, { text: 'Завтра', payload: JSON.stringify({ action: 'show_schedule', period: 'tomorrow' }) }, { text: 'Неделя', payload: JSON.stringify({ action: 'show_schedule', period: 'week' }) }],
          [{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]
        ];
        await botEdit(ctx, `🗓 На какой день показать расписание для преподавателя *${teacher.name}*?`, { attachments: [buildKeyboard(periodKeyboard)] });
      }
      else if (payload.action === 'faculty_page') {
        const facultyId = payload.faculty;
        const newPage = payload.page;
        if (!faculties[facultyId]) return;
        const totalPages = Math.ceil(faculties[facultyId].groups.length / 9);
        if (newPage >= 1 && newPage <= totalPages) {
          const keyboard = buildFacultyGroupKeyboard(newPage, facultyId);
          await botEdit(ctx, `📚 Группы факультета ${faculties[facultyId].name}:`, { attachments: [buildKeyboard(extractButtons(keyboard))] });
        }
      }
      else if (payload.action === 'back_to_faculties') {
        const mainFaculties = getMainFacultyList();
        const facultyButtons = mainFaculties.map(facId => ([{
          text: faculties[facId].name, payload: JSON.stringify({ action: 'faculty', faculty: facId })
        }]));
        facultyButtons.push([{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]);
        await botEdit(ctx, '🎓 Выберите факультет:', { attachments: [buildKeyboard(facultyButtons)] });
      }
      else if (payload.action === 'group') {
        const group = groups[payload.index];
        if (!group) return;
        const user = callback.user || ctx.update.message.sender;
        if (!user) return;
        const userId = user.user_id;
        const userData = await getUserData(userId);
        const userName = userData?.full_name || userData?.name || 'Неизвестный';

        await updateUserData(userId, { name: userName, group: group.name, chatId: chatId });
        userGroupChoice.set(chatId, { name: group.name, url: group.url, type: 'group' });

        const periodKeyboard = [
          [{ text: 'Сегодня', payload: JSON.stringify({ action: 'show_schedule', period: 'today' }) }, { text: 'Завтра', payload: JSON.stringify({ action: 'show_schedule', period: 'tomorrow' }) }, { text: 'Неделя', payload: JSON.stringify({ action: 'show_schedule', period: 'week' }) }],
          [{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]
        ];
        await botEdit(ctx, '🗓 На какой день показать расписание?', { attachments: [buildKeyboard(periodKeyboard)] });
      }
      
      else if (payload.action === 'schedule_today') {
        // Быстрое расписание на сегодня + квест view_schedule
        const userId = callback.user?.user_id || ctx.update?.callback?.user?.user_id || ctx.update?.message?.sender?.user_id;
        let choice = userGroupChoice.get(chatId);
        if (!choice && userId) {
          const userData = await getUserData(userId);
          const gName = userData?.group || userData?.group_name;
          if (gName) {
            const group = (typeof groups !== 'undefined' ? groups : []).find(g => g.name === gName);
            if (group) {
              choice = { name: group.name, url: group.url, type: 'group' };
              userGroupChoice.set(chatId, choice);
            }
          }
        }
        if (!choice) {
          await botEdit(ctx, '❌ Группа не выбрана. Открой «Расписание» и выбери группу в профиле.', {
            attachments: [buildKeyboard([
              [{ text: '📚 Выбрать группу', payload: JSON.stringify({ action: 'schedule_group' }) }],
              [{ text: '🔙 В меню', payload: JSON.stringify({ action: 'back_to_main' }) }]
            ])]
          });
          return;
        }
        const scheduleData = await fetchScheduleData(choice.url);
        if (!scheduleData) {
          await botEdit(ctx, `❌ Не удалось загрузить расписание для *${choice.name}*.`, {
            attachments: [buildKeyboard([[{ text: '🔙 В меню', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          return;
        }
        const text = choice.type === 'group'
          ? formatScheduleByPeriod(scheduleData, choice.name, 'today')
          : formatTeacherSchedule(scheduleData, choice.name, 'today');
        await botEdit(ctx, text, {
          attachments: [buildKeyboard([
            [
              { text: '📅 Завтра', payload: JSON.stringify({ action: 'show_schedule', period: 'tomorrow' }) },
              { text: '🗓 Неделя', payload: JSON.stringify({ action: 'show_schedule', period: 'week' }) }
            ],
            [{ text: '🔙 В меню', payload: JSON.stringify({ action: 'back_to_main' }) }]
          ])]
        });
        try { if (userId) await completeQuestRemote(userId, 'view_schedule'); } catch (_) {}
      }

      else if (payload.action === 'show_schedule') {
        let choice = userGroupChoice.get(chatId);
        if (!choice) {
          const userId = callback.user?.user_id || ctx.update.message?.sender?.user_id;
          if (userId) {
            const userData = await getUserData(userId);
            if (userData && userData.group) {
              const group = groups.find(g => g.name === userData.group);
              if (group) {
                choice = { name: group.name, url: group.url, type: 'group' };
                userGroupChoice.set(chatId, choice);
              }
            }
          }
        }
        if (!choice) {
          await botEdit(ctx, 'Сначала выберите группу или преподавателя.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          return;
        }
        const scheduleData = await fetchScheduleData(choice.url);
        if (!scheduleData) {
          await botEdit(ctx, `❌ Не удалось загрузить расписание для *${choice.name}*.`, {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
          });
          return;
        }
        const text = choice.type === 'group' ? formatScheduleByPeriod(scheduleData, choice.name, payload.period) : formatTeacherSchedule(scheduleData, choice.name, payload.period);
        await botEdit(ctx, text, { attachments: [buildKeyboard([[{ text: '🔙 В меню', payload: JSON.stringify({ action: 'back_to_main' }) }]])] });
        // ежедневка миниаппа: посмотрел расписание
        try {
          const uid = callback.user?.user_id || ctx.update?.callback?.user?.user_id || ctx.update?.message?.sender?.user_id;
          if (uid) await completeQuestRemote(uid, 'view_schedule');
        } catch (_) {}
      }
      // --- Рассылки деканата (студенты) ---
      else if (payload.action === 'student_selected') {
        const userId = payload.userId;
        const temp = deanBroadcastTemp.get(chatId);
        if (!temp) return;
        const student = temp.students.find(s => s.userId === userId);
        if (!student) return;
        temp.selectedUserId = userId;
        temp.messageId = messageId;
        deanBroadcastTemp.set(chatId, temp);
        userState.set(chatId, 'dean_awaiting_message_for_student');
        await botEdit(ctx, `💬 Введите сообщение для студента ${student.name}:`, {
          attachments: [buildKeyboard([[{ text: '🔙 Отмена', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
        });
      }
      else if (payload.action === 'broadcast_all') {
        const temp = deanBroadcastTemp.get(chatId);
        if (!temp) return;
        temp.messageId = messageId;
        deanBroadcastTemp.set(chatId, temp);
        userState.set(chatId, 'dean_awaiting_message_for_all');
        await botEdit(ctx, `💬 Введите сообщение для всей группы "${temp.group}":`, {
          attachments: [buildKeyboard([[{ text: '🔙 Отмена', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
        });
      }
      else if (payload.action === 'student_page') {
        const newPage = payload.page;
        const temp = deanBroadcastTemp.get(chatId);
        if (!temp) return;
        const totalPages = Math.ceil(temp.students.length / 10);
        if (newPage >= 1 && newPage <= totalPages) {
          temp.page = newPage;
          const keyboard = buildStudentsKeyboard(temp.students, newPage);
          await botEdit(ctx, `👥 Студенты группы "${temp.group}":`, { attachments: [buildKeyboard(extractButtons(keyboard))] });
          deanBroadcastTemp.set(chatId, temp);
        }
      }
      // ========== СООБЩИТЬ ОБ ОШИБКЕ ==========
      else if (payload.action === 'report_error') {
        userState.set(chatId, 'awaiting_error_report');
        await botEdit(ctx, '💬 Пожалуйста, опишите ошибку или проблему одним сообщением. Мы обязательно рассмотрим её.', {
          attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_main' }) }]])]
        });
      }
      // ========== ГОТОВО (справка) ==========
      else if (payload.action === 'document_ready') {
        const appointmentId = payload.appointment_id;
        const db = getDb();
        const appointment = await db.get('SELECT * FROM appointments WHERE id = ?', appointmentId);
        if (!appointment) {
          await botEdit(ctx, '❌ Запись не найдена.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
          });
          return;
        }
        if (!appointment.reason?.startsWith('Заказ документа')) {
          await botEdit(ctx, '❌ Это не заказ документа.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
          });
          return;
        }

        await setAppointmentReady(appointmentId);
        const studentUserId = appointment.user_id;
        if (studentUserId) {
          try {
            await bot.api.sendMessageToUser(studentUserId, `✅ Ваша справка "${appointment.reason}" готова! Можете забрать в деканате.`);
            await botEdit(ctx, '✅ Студент уведомлён, заказ помечен как выполненный.', {
              attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
            });
          } catch (e) {
            await botEdit(ctx, '❌ Не удалось отправить уведомление студенту.', {
              attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
            });
          }
        } else {
          await botEdit(ctx, '❌ У этой записи нет user_id.', {
            attachments: [buildKeyboard([[{ text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_menu' }) }]])]
          });
        }
      }
      else {
        logger.warn('CALLBACKS', `Неизвестный action: ${payload.action}`);
      }

    } catch (err) {
      logger.error('CALLBACKS', 'КРИТИЧЕСКАЯ ОШИБКА в обработчике колбэков:', err.message);
      console.error(err.stack);
    }
  });
}