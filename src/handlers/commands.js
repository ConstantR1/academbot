// src/handlers/commands.js – полная версия
import { config } from '../config.js';
import { sendMessage, getChatId, getUserId, getMrsLink } from '../utils.js';
import { getUserData, updateUserData, getDb } from '../database.js';
import { sendMainMenu } from './menu.js';
import { userState, sendTemp } from '../store.js';
import { groups, faculties } from '../services/groups.js';
import { getAIResponse } from '../services/aiService.js';
import { isAdmin, isCurator } from '../core/permissions.js';

export function registerCommands(bot) {
  console.log('========================================');
  console.log('=== registerCommands START ===');
  console.log('========================================');

  // ===== /testlog — тестовая команда =====
  bot.command('testlog', (ctx) => {
    console.log('📩 ТЕСТ: команда /testlog сработала!');
    ctx.reply('✅ Тестовая команда работает');
  });

  // ===== /ping =====
  bot.command('ping', (ctx) => {
    console.log('📩 /ping');
    ctx.reply('🏓 pong');
  });

  // ===== /help =====
  bot.command('help', (ctx) => {
    console.log('📩 /help');
    ctx.reply(
      'ℹ️ *Справка по боту*\n\n' +
      '/auth – авторизация\n' +
      '/menu – главное меню\n' +
      '/profile – ваш профиль\n' +
      '/mrs – ссылка для входа в МРС\n' +
      '/ask – задать вопрос ИИ-помощнику\n',
      { parse_mode: 'Markdown' }
    );
  });

  // ===== /menu =====
  bot.command('menu', async (ctx) => {
    console.log('📩 /menu');
    const chatId = getChatId(ctx);
    if (!chatId) return;
    await sendMainMenu(chatId, ctx);
  });

  // ===== /start =====
  bot.command('start', async (ctx) => {
    console.log('📩 /start');
    const chatId = getChatId(ctx);
    if (!chatId) return;
    const db = getDb();
    const user = await db.get('SELECT dekant_authorized FROM users WHERE chat_id = ?', chatId);
    if (user && user.dekant_authorized) {
      await ctx.reply('👋 *С возвращением!*\n\nИспользуйте /menu.', { parse_mode: 'Markdown' });
    } else {
      await ctx.reply('👋 *Добро пожаловать в бот Костромской ГСХА!*\n\nАвторизуйтесь: /auth.', { parse_mode: 'Markdown' });
    }
  });

  // ===== /profile =====
  bot.command('profile', async (ctx) => {
    console.log('📩 /profile');
    const userId = getUserId(ctx);
    if (!userId) return ctx.reply('❌ Не удалось определить ваш ID.');
    const user = await getUserData(userId);
    const name = user?.full_name || user?.name || 'Не указано';
    const group = user?.group || 'не выбрана';
    const isAuth = user?.dekant_authorized ? '✅ да' : '❌ нет';
    const mrsLogin = user?.mrs_login || 'не сохранён';
    let role = user?.role || 'student';
    if (isEnvAdmin(userId)) role = 'admin (env)';
    const facultyId = user?.faculty_id;
    const course = user?.course;
    const facultyName = facultyId ? (faculties[facultyId]?.name || facultyId) : 'не указан';
    const text =
      `👤 *Ваш профиль*\n\n` +
      `🆔 User ID: \`${userId}\`\n` +
      `👤 Имя: ${name}\n` +
      `📚 Группа: ${group}\n` +
      `🏛️ Факультет: ${facultyName}\n` +
      `📘 Курс: ${course || 'не указан'}\n` +
      `🔑 Авторизован: ${isAuth}\n` +
      `👤 Роль: ${role}\n` +
      `🔐 Логин МРС: ${mrsLogin}`;
    ctx.reply(text, { parse_mode: 'Markdown' });
  });

  // ===== /mrs =====
  bot.command('mrs', async (ctx) => {
    console.log('📩 /mrs');
    const userId = getUserId(ctx);
    if (!userId) return ctx.reply('❌ Не удалось определить ваш ID.');
    const user = await getUserData(userId);
    if (!user || !user.dekant_authorized) return ctx.reply('❌ Сначала /auth');
    const login = user.mrs_login;
    const password = user.mrs_password;
    if (!login || !password) return ctx.reply('❌ Данные МРС не найдены.');
    const link = getMrsLink(login, password);
    if (!link) return ctx.reply('❌ Не удалось сгенерировать ссылку.');
    ctx.reply(`🌐 *Вход в МРС*\n\n${link}`, { parse_mode: 'Markdown', disable_web_page_preview: true });
  });

  // ===== /send — с проверкой прав внутри =====
  bot.command('send', async (ctx) => {
    console.log('📩 /send');
    const chatId = getChatId(ctx);
    if (!chatId) return;
    const userId = getUserId(ctx);
    if (!userId) return;

    const user = await getUserData(userId);
    if (!user || !user.dekant_authorized) return ctx.reply('❌ Сначала /auth');
    if (!(await isCurator(userId, getUserData))) return ctx.reply('❌ Недостаточно прав.');

    userState.set(chatId, 'awaiting_recipient_login');
    sendTemp.set(chatId, { type: 'send' });
    ctx.reply('👤 Введите логин получателя:');
  });

  // ===== /sendid =====
  bot.command('sendid', async (ctx) => {
    console.log('========================================');
    console.log('📩 Получена команда /sendid');
    console.log('========================================');
    try {
      const adminId = getUserId(ctx);
      console.log('SENDID adminId =', adminId);
      if (!adminId) return ctx.reply('❌ Не удалось определить ваш ID.');

      const adminOk = await isAdmin(adminId, getUserData);
      console.log('SENDID isAdmin =', adminOk);
      if (!adminOk) return ctx.reply('❌ Команда доступна только администратору.');

      const text = ctx.message?.body?.text || '';
      console.log('SENDID text =', text);

      const match = text.match(/^\/sendid\s+(\d+)\s+([\s\S]+)$/);
      if (!match) {
        return ctx.reply(
          '❌ Формат: `/sendid <user_id> <текст>`\n' +
          'Пример: `/sendid 215496383 Привет!`',
          { parse_mode: 'Markdown' }
        );
      }
      const targetId = parseInt(match[1]);
      const messageText = match[2].trim();
      console.log('SENDID targetId =', targetId, 'текст =', messageText);

      const target = await getUserData(targetId);
      console.log('SENDID target =', JSON.stringify(target));
      if (!target) return ctx.reply(`❌ Пользователь с ID ${targetId} не найден.`);
      if (!target.chat_id) return ctx.reply(`❌ У пользователя ${targetId} нет chat_id.`);

      console.log('SENDID отправляем на chat_id =', target.chat_id);
      const result = await sendMessage(target.chat_id, `✉️ Сообщение от администратора:\n\n${messageText}`);
      console.log('SENDID Ответ API =', JSON.stringify(result));

      await ctx.reply(
        `✅ Сообщение отправлено пользователю ${target.full_name || target.name || targetId}.\n` +
        `chat_id = ${target.chat_id}`
      );
    } catch (e) {
      console.error('SENDID ❌ Ошибка:', e.message);
      console.error('SENDID Стек:', e.stack);
      await ctx.reply(`❌ Ошибка отправки: ${e.message}`);
    }
  });

  // ===== /dekanat_mode_on =====
  bot.command('dekanat_mode_on', async (ctx) => {
    console.log('📩 /dekanat_mode_on');
    const userId = getUserId(ctx);
    if (!userId) return ctx.reply('❌ Не удалось определить ваш ID.');
    if (!(await isAdmin(userId, getUserData))) return ctx.reply('❌ Только для админа.');
    const db = getDb();
    await db.run('UPDATE users SET dekanat_mode = 1 WHERE user_id = ?', userId);
    ctx.reply('✅ Режим деканата включён.');
  });

  // ===== /dekanat_mode_off =====
  bot.command('dekanat_mode_off', async (ctx) => {
    console.log('📩 /dekanat_mode_off');
    const userId = getUserId(ctx);
    if (!userId) return ctx.reply('❌ Не удалось определить ваш ID.');
    if (!(await isAdmin(userId, getUserData))) return ctx.reply('❌ Только для админа.');
    const db = getDb();
    await db.run('UPDATE users SET dekanat_mode = 0 WHERE user_id = ?', userId);
    ctx.reply('✅ Режим деканата выключен.');
  });

  // ===== /main_menu =====
  bot.command('main_menu', async (ctx) => {
    console.log('📩 /main_menu');
    const chatId = getChatId(ctx);
    if (!chatId) return;
    await sendMainMenu(chatId, ctx);
  });

  // ===== /miniapp =====
  bot.command('miniapp', async (ctx) => {
    console.log('📩 /miniapp');
    const chatId = getChatId(ctx);
    if (!chatId) return ctx.reply('❌ Не удалось определить чат.');
    const db = getDb();
    const user = await db.get('SELECT user_id FROM users WHERE chat_id = ?', chatId);
    if (!user) return ctx.reply('❌ Сначала /auth');
    const miniappUrl = `https://max.kgsxa.ru/miniapp?user_id=${user.user_id}`;
    await ctx.reply(`📱 ${miniappUrl}`, { disable_web_page_preview: true });
  });

  // ===== /neuro =====
  bot.command('neuro', async (ctx) => {
    console.log('📩 /neuro');
    const userId = getUserId(ctx);
    if (!userId) return ctx.reply('❌ Не удалось определить ваш ID.');
    const user = await getUserData(userId);
    if (!user || !user.dekant_authorized) return ctx.reply('❌ Сначала /auth');
    const text = ctx.message?.body?.text;
    if (!text) return ctx.reply('❌ Напишите вопрос.');
    const question = text.replace(/^\/neuro\s*/, '').trim();
    if (!question) return ctx.reply('❌ Введите вопрос.');
    await ctx.reply('🤔 Думаю...');
    try {
      const reply = await getAIResponse(question, userId);
      if (reply.length > 4000) {
        const chunks = reply.match(/[\s\S]{1,4000}/g) || [];
        for (const chunk of chunks) await ctx.reply(chunk);
      } else {
        await ctx.reply(`🤖 ${reply}`);
      }
    } catch (err) {
      console.error('[AI] Ошибка /neuro:', err);
      ctx.reply('❌ Ошибка.');
    }
  });

  // ===== /ask =====
  bot.command('ask', async (ctx) => {
    console.log('📩 /ask');
    const userId = getUserId(ctx);
    if (!userId) return ctx.reply('❌ Не удалось определить ваш ID.');
    const user = await getUserData(userId);
    if (!user || !user.dekant_authorized) return ctx.reply('❌ Сначала /auth');
    const text = ctx.message?.body?.text;
    if (!text) return ctx.reply('❌ Напишите вопрос.');
    const question = text.replace(/^\/ask\s*/, '').trim();
    if (!question) return ctx.reply('❌ Введите вопрос.');
    await ctx.reply('🤔 Думаю...');
    try {
      const reply = await getAIResponse(question, userId);
      if (reply.length > 4000) {
        const chunks = reply.match(/[\s\S]{1,4000}/g) || [];
        for (const chunk of chunks) await ctx.reply(chunk);
      } else {
        await ctx.reply(`🤖 ${reply}`);
      }
    } catch (err) {
      console.error('[AI] Ошибка /ask:', err);
      ctx.reply('❌ Ошибка.');
    }
  });

  console.log('========================================');
  console.log('=== registerCommands END ===');
  console.log('=== Зарегистрированы команды ===');
  console.log('========================================');
}

// Проверка, что userId входит в ADMIN_USER_ID (.env)
function isEnvAdmin(userId) {
  const raw = String(process.env.ADMIN_USER_ID || '');
  const ids = raw.split(',').map(s => parseInt(s.trim(), 10)).filter(Boolean);
  return ids.includes(parseInt(userId, 10));
}