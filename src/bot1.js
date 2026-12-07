import express from 'express';
import crypto from 'crypto';
import { Bot } from '@maxhub/max-bot-api';
import { config } from './config.js';
import { initDatabase } from './database.js';
import { loadGroups, loadTeachers } from './services/groups.js';
import { getChatId, getUserId } from './utils.js';
import { Keyboard } from '@maxhub/max-bot-api';

const bot = new Bot(config.token);

await initDatabase();
await loadGroups();
await loadTeachers();

// ---------- ТЕСТОВЫЕ ОБРАБОТЧИКИ ----------

// Команда для тестирования разных форматов клавиатуры
bot.command('testkb', async (ctx) => {
  const chatId = getChatId(ctx);
  console.log('🟢 testkb: chatId =', chatId);

  // --- Вариант 1: reply_markup с inline_keyboard (старый способ) ---
  await bot.api.sendMessageToChat(chatId, 'Формат 1: reply_markup + inline_keyboard', {
    reply_markup: {
      type: 'inline_keyboard',
      payload: {
        buttons: [[
          { type: 'callback', text: '1️⃣ Кнопка 1', payload: '{"action":"test","variant":1}' }
        ]]
      }
    }
  });

  // --- Вариант 2: attachments с Keyboard.inlineKeyboard ---
  const kb2 = Keyboard.inlineKeyboard([
    [ Keyboard.button.callback('2️⃣ Кнопка 2', '{"action":"test","variant":2}') ]
  ]);
  await bot.api.sendMessageToChat(chatId, 'Формат 2: attachments + Keyboard.inlineKeyboard', {
    attachments: [kb2]
  });

  // --- Вариант 3: reply_markup с результатом Keyboard.inlineKeyboard ---
  const kb3 = Keyboard.inlineKeyboard([
    [ Keyboard.button.callback('3️⃣ Кнопка 3', '{"action":"test","variant":3}') ]
  ]);
  await bot.api.sendMessageToChat(chatId, 'Формат 3: reply_markup + Keyboard.inlineKeyboard', {
    reply_markup: kb3
  });
});

// Обработчик ВСЕХ колбэков (message_callback)
bot.on('message_callback', async (ctx) => {
  console.log('🟣 ПОЛУЧЕН CALLBACK!');
  console.log('🟣 Полный контекст:', JSON.stringify(ctx.update, null, 2));

  const callback = ctx.update.callback;
  if (callback) {
    const payload = callback.payload;
    console.log('🟣 Payload:', payload);

    // Пытаемся ответить на callback
    try {
      await bot.api.answerOnCallback(callback.callback_id, { notification: ' ' });
      console.log('🟣 answerOnCallback выполнен');
    } catch (e) {
      console.error('🔴 Ошибка answerOnCallback:', e.message);
    }

    // Отправляем сообщение пользователю о том, что колбэк получен
    const chatId = ctx.update.message?.recipient?.chat_id;
    if (chatId) {
      await bot.api.sendMessageToChat(chatId, `✅ Колбэк получен! Данные: ${payload}`);
    }
  }
});

// ==================== Webhook-сервер с детальным логированием ====================
const webhookApp = express();
webhookApp.use(express.json());

const WEBHOOK_PORT = process.env.WEBHOOK_PORT || 4000;
const WEBHOOK_PATH = '/webhook/max-bot';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || crypto.randomBytes(32).toString('hex');

webhookApp.use((req, res, next) => {
  console.log(`📥 ${req.method} ${req.path} от ${req.ip}`);
  next();
});

webhookApp.post(WEBHOOK_PATH, (req, res) => {
  const body = req.body;
  console.log('📦 ВЕБХУК ТЕЛО:', JSON.stringify(body).slice(0, 600));

  if (body.update_type === 'message_callback') {
    console.log('🟣 Это message_callback!');
  } else if (body.message) {
    console.log('✉️ Это message_created:', body.message.body?.text);
  } else {
    console.log('❓ Неизвестный тип обновления:', body.update_type);
  }

  try {
    bot.handleUpdate(body);
    console.log('✅ handleUpdate выполнен');
  } catch (err) {
    console.error('❌ handleUpdate ошибка:', err.message);
  }
  res.sendStatus(200);
});

webhookApp.listen(WEBHOOK_PORT, '127.0.0.1', async () => {
  console.log(`🌐 Webhook-сервер на порту ${WEBHOOK_PORT}`);

  const webhookUrl = `https://max.kgsxa.ru${WEBHOOK_PATH}`;
  try {
    const response = await fetch('https://platform-api.max.ru/subscriptions', {
      method: 'POST',
      headers: {
        'Authorization': config.token,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        url: webhookUrl,
        update_types: ['message_created', 'message_callback'],   // обязательно!
        secret: WEBHOOK_SECRET
      })
    });
    const data = await response.json();
    console.log('📬 Ответ подписки:', JSON.stringify(data));
    if (data.success) console.log('✅ Webhook установлен');
    else console.error('❌ Ошибка подписки:', data);
  } catch (err) {
    console.error('❌ HTTP ошибка:', err.message);
  }
});

// Graceful shutdown
async function shutdown(signal) {
  console.log(`\n${signal} получен...`);
  try {
    await fetch('https://platform-api.max.ru/subscriptions', {
      method: 'DELETE',
      headers: { 'Authorization': config.token }
    });
  } catch (e) {}
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

console.log('🚀 Тестовый бот запущен (webhook)');