// src/services/auth.js – полная версия (с исправленным гостевым аккаунтом)
import { config } from '../config.js';
import { getChatId, getUserId } from '../utils.js';
import { getUserData, updateUserData, getDb } from '../database.js';
import { logger } from '../logger.js';
import { signInMaxToken, getMaxBotData } from './dekanatApi.js';
import { faculties } from './groups.js';
import { sendMainMenu } from '../handlers/menu.js'; // Импорт для возврата в меню

export const authState = new Map();

function getFacultyAndCourse(groupNumber) {
  if (!groupNumber) return { faculty_id: null, course: null };
  const match = groupNumber.match(/^(\d)(\d)/);
  if (!match) return { faculty_id: null, course: null };
  const facultyId = match[1];
  const course = match[2];
  if (faculties[facultyId]) {
    return { faculty_id: facultyId, course };
  }
  return { faculty_id: null, course: null };
}

export function registerAuthHandlers(bot) {
  bot.command('auth', async (ctx) => {
    const chatId = getChatId(ctx);
    if (!chatId) return;

    const senderUserId = ctx.update.message?.sender?.user_id;
    if (!senderUserId) return ctx.reply('❌ Не удалось определить ваш ID.');

    const db = getDb();
    const existing = await db.get('SELECT user_id, dekant_authorized FROM users WHERE chat_id = ?', chatId);

    // Если уже авторизован – показываем профиль и не запускаем заново
    if (existing && existing.dekant_authorized) {
      return ctx.reply(
        '✅ Вы уже авторизованы!\n\n' +
        'Используйте /menu для доступа к функциям или /profile для просмотра профиля.'
      );
    }

    // Если пользователь новый – показываем приветствие
    const userData = await db.get('SELECT user_id FROM users WHERE user_id = ?', senderUserId);
    const isNewUser = !userData;

    if (isNewUser) {
      await ctx.reply(
        '👋 *Добро пожаловать в бот Костромской ГСХА!*\n\n' +
        'Я помогу вам:\n' +
        '❄️ Смотреть расписание занятий\n' +
        '📝 Записываться на приём в деканат\n' +
        '📄 Заказывать справки\n' +
        '📱 Пользоваться мини-приложением\n\n' +
        '*Для начала работы нужно авторизоваться.*\n' +
        'Пожалуйста, введите ваш *логин* от личного кабинета:',
        { parse_mode: 'Markdown' }
      );
    } else {
      await ctx.reply(
        '🔑 *Авторизация*\n\n' +
        'Введите ваш *логин* от личного кабинета деканата:',
        { parse_mode: 'Markdown' }
      );
    }

    // Запускаем процесс авторизации
    authState.set(chatId, { step: 'login', chatId, senderUserId });
  });

  // Обработка диплинка /start=auth (если пришло как текст)
  bot.on('message_created', async (ctx, next) => {
    const text = ctx.message?.body?.text;
    if (!text) return next();

    const match = text.match(/^\/start[\s=]+auth$/i);
    if (!match) return next();

    const chatId = getChatId(ctx);
    if (!chatId) return next();

    const senderUserId = ctx.update.message?.sender?.user_id;
    if (!senderUserId) return next();

    const db = getDb();
    const existing = await db.get('SELECT user_id, dekant_authorized FROM users WHERE chat_id = ?', chatId);

    if (existing && existing.dekant_authorized) {
      return ctx.reply('✅ Вы уже авторизованы! Используйте /menu.');
    }

    const userData = await db.get('SELECT user_id FROM users WHERE user_id = ?', senderUserId);
    const isNewUser = !userData;

    if (isNewUser) {
      await ctx.reply(
        '👋 *Добро пожаловать в бот Костромской ГСХА!*\n\n' +
        'Для работы нужно авторизоваться.\n' +
        'Введите ваш *логин* от личного кабинета:',
        { parse_mode: 'Markdown' }
      );
    } else {
      await ctx.reply(
        '🔑 *Авторизация*\n\nВведите ваш *логин*:',
        { parse_mode: 'Markdown' }
      );
    }

    authState.set(chatId, { step: 'login', chatId, senderUserId });
    return;
  });

  // Обработка логина и пароля
  bot.on('message_created', async (ctx, next) => {
    const text = ctx.message?.body?.text;
    if (!text) return next();

    const chatId = getChatId(ctx);
    if (!chatId) return next();

    const state = authState.get(chatId);
    if (!state) return next();

    if (text.startsWith('/')) {
      authState.delete(chatId);
      return next();
    }

    if (state.step === 'login') {
      state.login = text.trim();
      state.step = 'password';
      authState.set(chatId, state);
      logger.info('AUTH', `Получен логин: ${state.login}`);
      return ctx.reply('🔒 *Введите пароль:*', { parse_mode: 'Markdown' });
    }

    if (state.step === 'password') {
      state.password = text.trim();
      const senderUserId = state.senderUserId || ctx.update.message?.sender?.user_id;
      const chatId = state.chatId || getChatId(ctx);
      logger.info('AUTH', `Получен пароль для логина: ${state.login}`);

      // ---------- МАСТЕР-АККАУНТ ----------
      const masterLogin = process.env.MASTER_LOGIN;
      const masterPassword = process.env.MASTER_PASSWORD;
      if (masterLogin && masterPassword && state.login === masterLogin && state.password === masterPassword) {
        authState.delete(chatId);
        const db = getDb();
        const existing = await db.get('SELECT user_id FROM users WHERE chat_id = ?', chatId);
        let userId = senderUserId;
        if (existing) {
          if (existing.user_id !== senderUserId) {
            await db.run('UPDATE users SET user_id = ? WHERE chat_id = ?', senderUserId, chatId);
          }
          userId = senderUserId;
        }

        await updateUserData(userId, {
          login: masterLogin,
          full_name: 'Администратор',
          name: 'Администратор',
          dekant_authorized: true,
          chatId: chatId,
          mrs_login: masterLogin,
          mrs_password: masterPassword,
          role: 'admin'
        });
        ctx.reply('✅ *Вы авторизованы как администратор!*', { parse_mode: 'Markdown' });
        return;
      }
      
      // ===== ГОСТЕВОЙ АККАУНТ (ИСПРАВЛЕНО) =====
      const GUEST_LOGIN = 'guest';
      const GUEST_PASSWORD = 'kgsxa2026';

      if (state.login === GUEST_LOGIN && state.password === GUEST_PASSWORD) {
        const db = getDb();
        const existing = await db.get('SELECT user_id FROM users WHERE chat_id = ?', chatId);
        
        // Объявляем userId, чтобы код не падал с ошибкой
        let userId = senderUserId;
        if (existing) {
          if (existing.user_id !== senderUserId) {
            await db.run('UPDATE users SET user_id = ? WHERE chat_id = ?', senderUserId, chatId);
          }
          userId = senderUserId;
        }

        await updateUserData(userId, {
          login: GUEST_LOGIN,
          full_name: ctx.update.message?.sender?.name || 'Гостевой студент',
          name: ctx.update.message?.sender?.name || 'Гостевой студент',
          group: null, // Группа пока не выбрана
          course: null,
          faculty_id: null,
          dekant_authorized: true, // Разрешаем пользоваться ботом
          role: 'student',
          chatId: chatId,
          mrs_login: null,
          mrs_password: null
        });
        
        authState.delete(chatId); // Убираем состояние авторизации
        
        await ctx.reply(
          '✅ *Вы успешно авторизованы как гостевой студент!*\n\n' +
          '⚠️ Вам нужно вручную выбрать свою группу. Для этого:\n' +
          '1. Нажмите кнопку «Профиль» в меню.\n' +
          '2. Нажмите «✏️ Изменить данные».\n' +
          '3. Выберите факультет и вашу группу из списка.',
          { parse_mode: 'Markdown' }
        );
        await sendMainMenu(chatId, ctx);
        return; // Выходим, чтобы не идти в деканат
      }
      // ===== КОНЕЦ ГОСТЕВОГО АККАУНТА =====

      ctx.reply('🔄 Авторизация в системе деканата, пожалуйста, подождите...');

      try {
        const result = await signInMaxToken(senderUserId, state.login, state.password, String(senderUserId));
        if (!result.success) {
          authState.delete(chatId);
          return ctx.reply(`❌ Ошибка авторизации: ${result.error}`);
        }

        const studentId = result.data?.studentId || senderUserId;
        console.log('[AUTH] Используем studentId для GetMaxBotData:', studentId);

        const userDataResult = await getMaxBotData(studentId);
        if (!userDataResult.success) {
          authState.delete(chatId);
          return ctx.reply(`❌ Ошибка получения данных пользователя: ${userDataResult.error}`);
        }

        const userData = userDataResult.user || {};
        console.log('📊 Данные пользователя из GetMaxBotData:', JSON.stringify(userData, null, 2));

        const lastName = userData['Фамилия'] || '';
        const firstName = userData['Имя'] || '';
        const middleName = userData['Отчество'] || '';
        const fullName = [lastName, firstName, middleName].filter(Boolean).join(' ') || state.login;
        const groupNumber = userData['Номер группы'] || null;

        const { faculty_id, course } = getFacultyAndCourse(groupNumber);

        const db = getDb();
        const existing = await db.get('SELECT user_id FROM users WHERE chat_id = ?', chatId);
        let userId = senderUserId;
        if (existing) {
          if (existing.user_id !== senderUserId) {
            await db.run('UPDATE users SET user_id = ? WHERE chat_id = ?', senderUserId, chatId);
          }
          userId = senderUserId;
        }

        await updateUserData(userId, {
          login: state.login,
          full_name: fullName,
          name: fullName,
          group: groupNumber,
          faculty_id: faculty_id,
          course: course,
          dekant_authorized: true,
          role: 'student',
          chatId: chatId,
          mrs_login: state.login,
          mrs_password: state.password
        });

        authState.delete(chatId);

        const facultyName = faculty_id ? (faculties[faculty_id]?.name || faculty_id) : 'не указан';
        ctx.reply(
          `✅ *Авторизация успешна!*\n\n` +
          `👤 ФИО: ${fullName}\n` +
          `📚 Группа: ${groupNumber || 'не указана'}\n` +
          `🏛️ Факультет: ${facultyName}\n` +
          `📘 Курс: ${course || 'не указан'}\n` +
          `👤 Роль: студент`,
          { parse_mode: 'Markdown' }
        );

      } catch (e) {
        logger.error('AUTH', 'Ошибка:', e.message);
        authState.delete(chatId);
        ctx.reply(`❌ Ошибка авторизации: ${e.message}`);
      }

      return;
    }

    return next();
  });
}