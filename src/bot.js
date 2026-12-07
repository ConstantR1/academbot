// src/bot.js
import { Bot, session } from '@maxhub/max-bot-api';
import { config } from './config.js';
import { initDatabase, getDb } from './database.js';
import { loadGroups, loadTeachers } from './services/groups.js';
import { registerCallbacks } from './handlers/callbacks.js';
import { registerStates } from './handlers/states.js';
import { registerBookingHandlers } from './handlers/booking.js';
import { registerAuthHandlers } from './services/auth.js';
import { getChatId, getUserId, getMrsLink, botReply } from './utils.js';
import { sendMainMenu, sendDeanMenu } from './handlers/menu.js';
import { getAIResponse } from './services/aiService.js';

export const bot = new Bot(config.token);

await initDatabase();
await loadGroups();
await loadTeachers();

// Добавляем сессию, чтобы работал lastBotMid
bot.use(session({ defaultSession: () => ({}) }));

const ADMIN_USER_ID = process.env.ADMIN_USER_ID ? String(process.env.ADMIN_USER_ID).trim() : null;

function getSenderId(ctx) {
  const fromMessage = ctx.update?.message?.sender?.user_id;
  const fromCallback = ctx.update?.callback?.user?.user_id;
  const fromUser = ctx.update?.user?.user_id;
  const result = fromMessage || fromCallback || fromUser || null;
  return result ? String(result).trim() : null;
}

function isMainAdmin(ctx) {
  const senderId = getSenderId(ctx);
  return ADMIN_USER_ID && senderId === ADMIN_USER_ID;
}

// ===== ОБРАБОТЧИК BOT_STARTED =====
bot.on('bot_started', async (ctx) => {
  const chatId = getChatId(ctx);
  if (!chatId) return;
  console.log('🚀 Бот запущен пользователем:', ctx.user?.user_id);
  
  // Отправляем приветствие (и сохраняем mid в сессии)
  await botReply(ctx, '👋 Добро пожаловать!', { attachments: [/* клавиатура */] });
  await sendMainMenu(chatId, ctx);
});


// ===== ОБРАБОТЧИК /send, /send_to, /who – РЕГИСТРИРУЕТСЯ ПЕРВЫМ =====
bot.on('message_created', async (ctx, next) => {
  const text = ctx.message?.body?.text || '';

  // ============ /who <id> – информация о пользователе ============
  if (text === '/who' || text.startsWith('/who ')) {
    console.log('📩 Перехвачен /who');

    const chatId = getChatId(ctx);
    if (!chatId) return next();

    if (!isMainAdmin(ctx)) {
      await ctx.reply(
        `❌ Команда доступна только главному администратору.\n` +
        `Ваш ID: \`${getSenderId(ctx) || 'неизвестен'}\`\n` +
        `Ожидается: \`${ADMIN_USER_ID || 'не задан'}\``,
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const args = text.replace(/^\/who\s*/, '').trim();
    if (!args) {
      await ctx.reply(
        '📖 *Использование:*\n' +
        '`/who <user_id>`\n\n' +
        'Пример:\n' +
        '`/who 215496383`',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const targetId = parseInt(args.split(/\s+/)[0]);
    if (isNaN(targetId) || targetId <= 0) {
      await ctx.reply('❌ ID должен быть положительным числом.');
      return;
    }

    console.log(`[WHO] Запрос информации о пользователе ${targetId}`);

    try {
      let userInfo = null;
      let source = '';

      try {
        userInfo = await bot.api.getChat(targetId);
        source = 'getChat';
        console.log(`[WHO] getChat вернул:`, JSON.stringify(userInfo, null, 2));
      } catch (e1) {
        console.log(`[WHO] getChat не сработал: ${e1.message}`);
      }

      if (!userInfo) {
        try {
          userInfo = await bot.api.getChatMembership(targetId);
          source = 'getChatMembership';
          console.log(`[WHO] getChatMembership вернул:`, JSON.stringify(userInfo, null, 2));
        } catch (e2) {
          console.log(`[WHO] getChatMembership не сработал: ${e2.message}`);
        }
      }

      if (!userInfo) {
        const { getUserData } = await import('./database.js');
        const localUser = await getUserData(targetId);
        if (localUser) {
          const name = localUser.full_name || localUser.name || 'Имя не найдено в MAX';
          await ctx.reply(
            `ℹ️ *Информация о пользователе* \`${targetId}\`\n\n` +
            `(Данные из локальной БД, т.к. MAX не вернул профиль)\n\n` +
            `👤 Имя: ${name}\n` +
            `📚 Группа: ${localUser.group || '—'}\n` +
            `🏛️ Факультет: ${localUser.faculty_id || '—'}\n` +
            `📘 Курс: ${localUser.course || '—'}\n` +
            `👑 Роль: ${localUser.role || 'student'}`,
            { parse_mode: 'Markdown' }
          );
        } else {
          await ctx.reply(`❌ Не удалось получить информацию о пользователе \`${targetId}\`.`, { parse_mode: 'Markdown' });
        }
        return;
      }

      const firstName = userInfo.first_name || userInfo.firstName || '';
      const lastName = userInfo.last_name || userInfo.lastName || '';
      const userName = userInfo.username ? `@${userInfo.username}` : '';
      const title = userInfo.title || '';
      const name = userInfo.name || [firstName, lastName].filter(Boolean).join(' ') || title || 'Без имени';
      const isBot = userInfo.is_bot ?? userInfo.isBot ?? '—';
      const lastActivity = userInfo.last_activity_time
        ? new Date(userInfo.last_activity_time).toLocaleString('ru-RU')
        : '—';

      const { getUserData } = await import('./database.js');
      const localUser = await getUserData(targetId);

      let reply = `👤 *Информация о пользователе* \`${targetId}\`\n\n`;
      reply += `📛 Имя: *${name}*\n`;
      if (userName) reply += `🔗 Username: ${userName}\n`;
      if (firstName) reply += `📝 Имя: ${firstName}\n`;
      if (lastName) reply += `📝 Фамилия: ${lastName}\n`;
      if (title) reply += `❄️ Title: ${title}\n`;
      reply += `🤖 Бот: ${isBot === true ? 'да' : 'нет'}\n`;
      reply += `🕐 Последняя активность: ${lastActivity}\n`;
      reply += `📡 Источник: \`${source}\`\n`;

      if (localUser) {
        reply += `\n📚 *Из локальной БД:*\n`;
        reply += `📚 Группа: ${localUser.group || '—'}\n`;
        reply += `🏛️ Факультет: ${localUser.faculty_id || '—'}\n`;
        reply += `📘 Курс: ${localUser.course || '—'}\n`;
        reply += `👑 Роль: ${localUser.role || 'student'}\n`;
        if (localUser.login) reply += `🔑 Логин: ${localUser.login}\n`;
      }

      await ctx.reply(reply, { parse_mode: 'Markdown' });
      console.log(`[WHO] ✅ Информация о ${targetId} отправлена`);
    } catch (err) {
      console.error('[WHO] ❌ Ошибка:', err);
      await ctx.reply(`❌ Ошибка получения информации: ${err.message}`);
    }
    return;
  }

  // ============ /send_to <id> <текст> ============
  if (text === '/send_to' || text.startsWith('/send_to ')) {
    console.log('📩 Перехвачен /send_to');

    const chatId = getChatId(ctx);
    if (!chatId) return next();

    const senderUserId = getSenderId(ctx);
    console.log(`[SEND_TO] senderUserId = "${senderUserId}", ADMIN_USER_ID = "${ADMIN_USER_ID}"`);

    if (!ADMIN_USER_ID) {
      await ctx.reply('❌ Команда недоступна: ADMIN_USER_ID не задан в .env');
      return;
    }

    if (!senderUserId || senderUserId !== ADMIN_USER_ID) {
      await ctx.reply(
        `❌ Команда доступна только главному администратору.\n` +
        `Ваш ID: \`${senderUserId || 'неизвестен'}\`\n` +
        `Ожидается: \`${ADMIN_USER_ID}\``,
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const args = text.replace(/^\/send_to\s*/, '').trim();
    if (!args) {
      await ctx.reply(
        '📖 *Использование:*\n' +
        '`/send_to <id> <текст сообщения>`\n\n' +
        'Пример:\n' +
        '`/send_to 215496383 Привет! Это тестовое сообщение.`',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const parts = args.split(/\s+/);
    const targetIdStr = parts[0];
    const messageText = parts.slice(1).join(' ');
    const targetId = parseInt(targetIdStr);

    if (isNaN(targetId) || targetId <= 0) {
      await ctx.reply('❌ Первый аргумент должен быть числовым ID пользователя.');
      return;
    }

    if (!messageText) {
      await ctx.reply('❌ Не указан текст сообщения. Использование: `/send_to <id> <текст>`', { parse_mode: 'Markdown' });
      return;
    }

    console.log(`[SEND_TO] Отправка пользователю ${targetId}: "${messageText.substring(0, 50)}..."`);

    try {
      await bot.api.sendMessageToUser(targetId, `📩 Сообщение от администратора:\n\n${messageText}`);
      await ctx.reply(`✅ Сообщение отправлено пользователю \`${targetId}\`.`, { parse_mode: 'Markdown' });
      console.log(`[SEND_TO] ✅ Успешно отправлено пользователю ${targetId}`);
    } catch (err) {
      console.error('[SEND_TO] ❌ Ошибка:', err);
      await ctx.reply(
        `❌ Не удалось отправить сообщение пользователю \`${targetId}\`.\n` +
        `Ошибка: ${err.message}`,
        { parse_mode: 'Markdown' }
      );
    }
    return;
  }

  // ============ /send <логин> <текст> ============
  if (text === '/send' || text.startsWith('/send ')) {
    console.log('📩 Перехвачен /send');

    const chatId = getChatId(ctx);
    if (!chatId) return next();

    const senderUserId = getSenderId(ctx);
    if (!senderUserId) return next();

    const { getUserData } = await import('./database.js');
    const user = await getUserData(parseInt(senderUserId));

    if (!user || !user.dekant_authorized) {
      await ctx.reply('❌ Сначала авторизуйтесь.');
      return;
    }

    if (user.role !== 'admin' && user.role !== 'curator') {
      await ctx.reply('❌ Недостаточно прав.');
      return;
    }

    const args = text.replace(/^\/send\s*/, '').trim();
    if (!args) {
      await ctx.reply(
        '📖 *Использование:*\n' +
        '`/send <логин> <текст>`\n\n' +
        'Пример:\n' +
        '`/send ivanov Привет! Это сообщение от куратора.`',
        { parse_mode: 'Markdown' }
      );
      return;
    }

    const parts = args.split(/\s+/);
    const recipientLogin = parts[0];
    const messageText = parts.slice(1).join(' ');

    if (!messageText) {
      await ctx.reply('❌ Не указан текст сообщения.');
      return;
    }

    const { findUserByLogin } = await import('./database.js');
    const recipient = await findUserByLogin(recipientLogin);
    if (!recipient) {
      await ctx.reply(`❌ Пользователь с логином "${recipientLogin}" не найден.`);
      return;
    }

    if (!recipient.chat_id) {
      await ctx.reply(`❌ У пользователя "${recipientLogin}" нет chat_id.`);
      return;
    }

    try {
      await bot.api.sendMessageToChat(
        recipient.chat_id,
        `✉️ Сообщение от *${ctx.update.message.sender.name || 'Администратора'}*:\n\n${messageText}`,
        { parse_mode: 'Markdown' }
      );
      await ctx.reply(`✅ Сообщение отправлено пользователю \`${recipientLogin}\`.`, { parse_mode: 'Markdown' });
    } catch (err) {
      console.error('[SEND] Ошибка:', err);
      await ctx.reply(`❌ Не удалось отправить сообщение.\nОшибка: ${err.message}`);
    }
    return;
  }

  return next();
});

// Команды для меню
bot.api.setMyCommands([
  { name: 'ping', description: 'Проверка связи' },
  { name: 'help', description: 'Помощь' },
  { name: 'auth', description: 'Авторизация в системе' },
  { name: 'profile', description: 'Мой профиль' },
  { name: 'menu', description: 'Главное меню' },
  { name: 'miniapp', description: 'Открыть мини-приложение' },
  { name: 'mrs', description: 'Ссылка для входа в МРС' },
]).catch(err => console.warn('⚠️ Не удалось установить команды:', err.message));

// ===== ВСПОМОГАТЕЛЬНЫЕ ФУНКЦИИ =====
async function getUserData(userId) {
  const { getUserData } = await import('./database.js');
  return getUserData(userId);
}

// ===== КОМАНДЫ =====

bot.command('ping', async (ctx) => {
  console.log('📩 /ping');
  await ctx.reply('🏓 pong');
});

bot.command('help', async (ctx) => {
  console.log('📩 /help');
  await ctx.reply(
    'ℹ️ *Справка по боту*\n\n' +
    '/auth – авторизация\n' +
    '/menu – главное меню\n' +
    '/profile – ваш профиль\n' +
    '/send <логин> <текст> – отправить по логину (куратор/админ)\n' +
    '/send_to <id> <текст> – отправить по ID (только админ)\n' +
    '/who <id> – информация о пользователе (только админ)\n' +
    '/mrs – ссылка для входа в МРС\n' +
    '/ask – задать вопрос ИИ-помощнику\n' +
    '/neuro – задать вопрос нейросети (GPT-4o)',
    { parse_mode: 'Markdown' }
  );
});

bot.command('profile', async (ctx) => {
  console.log('📩 /profile');
  const userId = getSenderId(ctx);
  if (!userId) {
    await ctx.reply('❌ Не удалось определить ваш ID.');
    return;
  }
  const user = await getUserData(parseInt(userId));
  const name = user?.full_name || user?.name || 'Не указано';
  const group = user?.group || 'не выбрана';
  const isAuth = user?.dekant_authorized ? '✅ да' : '❌ нет';
  const text = `👤 *Ваш профиль*\n\n🆔 User ID: \`${userId}\`\n👤 Имя: ${name}\n📚 Группа: ${group}\n🔑 Авторизован: ${isAuth}\n\nЭтот ID можно использовать в мини-приложении.`;
  await ctx.reply(text, { parse_mode: 'Markdown' });
});

bot.command('menu', async (ctx) => {
  console.log('📩 /menu');
  const chatId = getChatId(ctx);
  if (!chatId) return;
  const userId = getSenderId(ctx);
  if (!userId) {
    await sendMainMenu(chatId, null);
    return;
  }
  try {
    const db = getDb();
    const row = await db.get('SELECT dekanat_mode FROM users WHERE user_id = ?', parseInt(userId));
    const isDekanatMode = row && row.dekanat_mode === 1;
    if (isDekanatMode) {
      await sendDeanMenu(chatId, ctx);
    } else {
      await sendMainMenu(chatId, ctx);
    }
  } catch (e) {
    console.error('Ошибка при проверке dekanat_mode:', e);
    await sendMainMenu(chatId, ctx);
  }
});

bot.command('miniapp', async (ctx) => {
  console.log('📩 /miniapp');
  const chatId = getChatId(ctx);
  if (!chatId) {
    await ctx.reply('❌ Не удалось определить чат.');
    return;
  }
  const db = getDb();
  const user = await db.get('SELECT user_id FROM users WHERE chat_id = ?', chatId);
  if (!user) {
    await ctx.reply('❌ Вы не авторизованы. Сначала выполните /auth.');
    return;
  }
  const userId = user.user_id;
  const miniappUrl = `https://max.kgsxa.ru/miniapp?user_id=${userId}`;
  await ctx.reply(`📱 Нажмите на ссылку, чтобы открыть мини-приложение:\n${miniappUrl}`, { disable_web_page_preview: true });
});

bot.command('mrs', async (ctx) => {
  console.log('📩 /mrs');
  const userId = getSenderId(ctx);
  if (!userId) {
    await ctx.reply('❌ Не удалось определить ваш ID.');
    return;
  }
  const user = await getUserData(parseInt(userId));
  if (!user || !user.dekant_authorized) {
    await ctx.reply('❌ Сначала авторизуйтесь.');
    return;
  }
  const login = user.mrs_login;
  const password = user.mrs_password;
  if (!login || !password) {
    await ctx.reply('❌ Данные МРС не найдены.');
    return;
  }
  const link = getMrsLink(login, password);
  if (!link) {
    await ctx.reply('❌ Не удалось сгенерировать ссылку.');
    return;
  }
  await ctx.reply(`🌐 *Вход в МРС*\n\n${link}`, { parse_mode: 'Markdown', disable_web_page_preview: true });
});

// ===== Режим деканата =====
bot.command('dekanat_mode_on', async (ctx) => {
  console.log('📩 /dekanat_mode_on');
  const userId = getSenderId(ctx);
  if (!userId) {
    await ctx.reply('❌ Не удалось определить ваш ID.');
    return;
  }
  const user = await getUserData(parseInt(userId));
  if (!user || user.role !== 'admin') {
    await ctx.reply('❌ Команда только для администратора.');
    return;
  }
  const db = getDb();
  await db.run('UPDATE users SET dekanat_mode = 1 WHERE user_id = ?', parseInt(userId));
  await ctx.reply('✅ Режим деканата включён.');
});

bot.command('dekanat_mode_off', async (ctx) => {
  console.log('📩 /dekanat_mode_off');
  const userId = getSenderId(ctx);
  if (!userId) {
    await ctx.reply('❌ Не удалось определить ваш ID.');
    return;
  }
  const user = await getUserData(parseInt(userId));
  if (!user || user.role !== 'admin') {
    await ctx.reply('❌ Команда только для администратора.');
    return;
  }
  const db = getDb();
  await db.run('UPDATE users SET dekanat_mode = 0 WHERE user_id = ?', parseInt(userId));
  await ctx.reply('✅ Режим деканата выключён.');
});

bot.command('main_menu', async (ctx) => {
  console.log('📩 /main_menu');
  const chatId = getChatId(ctx);
  if (!chatId) return;
  await sendMainMenu(chatId, null);
});

// ===== КОМАНДЫ ДЛЯ ИИ =====
bot.command('ask', async (ctx) => {
  console.log('📩 Получена команда /ask');
  const userId = getSenderId(ctx);
  if (!userId) {
    await ctx.reply('❌ Не удалось определить ваш ID.');
    return;
  }
  const user = await getUserData(parseInt(userId));
  if (!user || !user.dekant_authorized) {
    await ctx.reply('❌ Сначала авторизуйтесь.');
    return;
  }
  const text = ctx.message?.body?.text;
  if (!text) {
    await ctx.reply('❌ Напишите вопрос после команды /ask.');
    return;
  }
  const question = text.replace(/^\/ask\s*/, '').trim();
  if (!question) {
    await ctx.reply('❌ Введите вопрос.');
    return;
  }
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
    console.error('Ошибка /ask:', err);
    await ctx.reply('❌ Произошла ошибка. Попробуйте позже.');
  }
});

bot.command('neuro', async (ctx) => {
  console.log('📩 Получена команда /neuro');
  const userId = getSenderId(ctx);
  if (!userId) {
    await ctx.reply('❌ Не удалось определить ваш ID.');
    return;
  }
  const user = await getUserData(parseInt(userId));
  if (!user || !user.dekant_authorized) {
    await ctx.reply('❌ Сначала авторизуйтесь.');
    return;
  }
  const text = ctx.message?.body?.text;
  if (!text) {
    await ctx.reply('❌ Напишите вопрос после команды /neuro.');
    return;
  }
  const question = text.replace(/^\/neuro\s*/, '').trim();
  if (!question) {
    await ctx.reply('❌ Введите вопрос.');
    return;
  }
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
    console.error('Ошибка /neuro:', err);
    await ctx.reply('❌ Произошла ошибка. Попробуйте позже.');
  }
});

// ===== РЕГИСТРАЦИЯ ОБРАБОТЧИКОВ =====
registerAuthHandlers(bot);
registerBookingHandlers(bot);
registerCallbacks(bot);
registerStates(bot);

bot.catch((err) => {
  console.error('❌ Ошибка в боте:', err);
});

console.log('✅ Бот инициализирован, все команды зарегистрированы');
console.log(`👑 ADMIN_USER_ID из .env: "${ADMIN_USER_ID || 'НЕ ЗАДАН'}"`);