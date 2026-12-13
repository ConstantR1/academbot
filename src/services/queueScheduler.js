// src/services/queueScheduler.js
import { getDb, getNextBotTicketFromDB } from '../database.js';
import { sendMessageToUser } from '../utils.js';
import { logger } from '../logger.js';

/**
 * Проверяет записи бота на консультацию и добавляет их в очередь,
 * если до времени записи осталось 5 минут или меньше, и они ещё не добавлены.
 */
export async function processPendingBotAppointments() {
  const db = getDb();
  const now = new Date();
  const today = now.toLocaleDateString('ru-RU');
  const currentMinutes = now.getHours() * 60 + now.getMinutes();

  // Получаем все ботовские записи на сегодня (консультации), которые ещё не в очереди
  const appointments = await db.all(
    `SELECT a.*, w.window_id 
     FROM appointments a
     LEFT JOIN queue q ON q.appointment_id = a.id
     LEFT JOIN window_settings w ON json_extract(w.faculties, '$') LIKE '%' || a.faculty || '%'
     WHERE a.date = ? 
       AND a.source = 'bot' 
       AND a.reason NOT LIKE 'Заказ документа%'
       AND q.id IS NULL
       AND a.status IS NULL
       AND a.time != ''
     ORDER BY a.time`,
    today
  );

  for (const app of appointments) {
    const [hours, minutes] = app.time.split(':').map(Number);
    const appMinutes = hours * 60 + minutes;
    const diff = appMinutes - currentMinutes;

    // Если до записи осталось 5 минут или меньше, или время уже прошло, добавляем в очередь
    if (diff <= 5) {
      // Определяем window_id
      let windowId = app.window_id;
      if (!windowId) {
        const fallbackMap = { '2': 1, '3': 1, '4': 2, '5': 2, '6': 2, '7': 3, '8': 3 };
        windowId = fallbackMap[app.faculty] || 1;
      }

      // Генерируем талон М01, М02 и т.д.
      const ticketNumber = await getNextBotTicketFromDB();

      // Добавляем в очередь с новым талоном
      await db.run(
        `INSERT INTO queue (number, faculty_id, status, created_at, window_id, appointment_id)
         VALUES (?, ?, 'waiting', datetime('now'), ?, ?)`,
        ticketNumber, app.faculty, windowId, app.id
      );

      logger.info(`[SCHEDULER] Добавлена ботовская запись в очередь: ${ticketNumber} (${app.user_name}) на ${app.time}`);

      // Отправляем сообщение пользователю в MAX
      if (app.user_id) {
        try {
          await sendMessageToUser(
            app.user_id, 
            `🎫 Ваш талон: *${ticketNumber}*\n\nПожалуйста, подойдите к окну *${windowId}* в *${app.time}*.`
          );
        } catch (e) {
          logger.error(`[SCHEDULER] Не удалось отправить талон пользователю ${app.user_id}:`, e.message);
        }
      }
    }
  }
}