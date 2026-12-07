// src/start-bot.js – полная версия с подпиской на bot_started
import { bot } from './bot.js';
import { config } from './config.js';
import cron from 'node-cron';
import express from 'express';
import crypto from 'crypto';
import { checkScheduleUpdates } from './services/scheduleChecker.js';
import { sendPairReminders } from './services/reminder.js';
import { processPendingBotAppointments } from './services/queueScheduler.js';

console.log('🚀 Запуск бота (start-bot.js)...');

const webhookApp = express();
webhookApp.use(express.json());

// Логируем все запросы к вебхуку
webhookApp.use((req, res, next) => {
  console.log(`📨 [${req.method}] ${req.url}`, JSON.stringify(req.body, null, 2));
  next();
});

const WEBHOOK_PORT = process.env.WEBHOOK_PORT || 4000;
const WEBHOOK_PATH = '/webhook/max-bot';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || crypto.randomBytes(32).toString('hex');

// Обработчик вебхука
webhookApp.post(WEBHOOK_PATH, (req, res) => {
  console.log('🔄 Обработка обновления...');
  try {
    bot.handleUpdate(req.body);
  } catch (err) {
    console.error('❌ handleUpdate:', err.message);
  }
  res.sendStatus(200);
});

webhookApp.listen(WEBHOOK_PORT, '127.0.0.1', async () => {
  console.log(`🌐 Webhook-сервер на порту ${WEBHOOK_PORT}`);

  // Проверяем текущие подписки
  try {
    const getResp = await fetch('https://platform-api.max.ru/subscriptions', {
      headers: { 'Authorization': config.token }
    });
    const subscriptions = await getResp.json();
    console.log('📋 Текущие подписки:', JSON.stringify(subscriptions, null, 2));
  } catch (e) {
    console.error('❌ Не удалось получить подписки:', e.message);
  }

  // Устанавливаем вебхук с подпиской на bot_started
  const webhookUrl = `https://max.kgsxa.ru${WEBHOOK_PATH}`;
  try {
    const resp = await fetch('https://platform-api.max.ru/subscriptions', {
      method: 'POST',
      headers: { 'Authorization': config.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: webhookUrl,
        update_types: ['message_created', 'message_callback', 'bot_started'],
        secret: WEBHOOK_SECRET
      })
    });
    const data = await resp.json();
    if (data.success) {
      console.log('✅ Webhook установлен с подпиской на bot_started');
    } else {
      console.error('❌ Ошибка подписки:', data);
    }
  } catch (e) {
    console.error('❌ HTTP ошибка при установке вебхука:', e.message);
  }
});

// Фоновые задачи
cron.schedule('0 * * * *', () => checkScheduleUpdates().catch(console.error));
cron.schedule('* * * * *', () => sendPairReminders().catch(console.error));
// Каждую минуту проверяем ботовские записи для добавления в очередь
cron.schedule('* * * * *', () => {
  processPendingBotAppointments().catch(console.error);
});
console.log('⏲️ Фоновые задачи запущены');

// Корректное завершение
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

console.log('🚀 Бот готов (webhook)');