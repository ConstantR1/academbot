import { getDb, isReminderSent, markReminderSent } from '../database.js';
import { groups } from './groups.js';
import { fetchScheduleData } from './schedule.js';
import { sendMessage } from '../utils.js';

function timeToMinutes(timeStr) {
  const [hours, minutes] = timeStr.split(':').map(Number);
  return hours * 60 + minutes;
}

export async function sendPairReminders() {
  console.log('⏰ Проверка напоминаний о парах...');
  const db = getDb();
  const now = new Date();
  const todayStr = now.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' }).replace(/\//g, '.');
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  const targetMinutes = nowMinutes + 10;

  const userGroups = await db.all('SELECT DISTINCT group_name FROM users WHERE group_name IS NOT NULL AND group_name != ""');
  if (userGroups.length === 0) return;

  for (const { group_name } of userGroups) {
    const group = groups.find(g => g.name === group_name);
    if (!group) continue;

    try {
      const scheduleData = await fetchScheduleData(group.url);
      if (!scheduleData) continue;

      const todaySchedule = scheduleData.find(day => day.date.startsWith(todayStr));
      if (!todaySchedule) continue;

      for (const lesson of todaySchedule.lessons) {
        const timeMatch = lesson.pairInfo.match(/(\d{1,2}):(\d{2})/);
        if (!timeMatch) continue;
        const startHour = parseInt(timeMatch[1]);
        const startMinute = parseInt(timeMatch[2]);
        const startMinutes = startHour * 60 + startMinute;

        if (Math.abs(startMinutes - targetMinutes) <= 1) {
          const alreadySent = await isReminderSent(group_name, todayStr, lesson.pairInfo);
          if (!alreadySent) {
            const users = await db.all('SELECT chat_id FROM users WHERE group_name = ? AND chat_id IS NOT NULL', group_name);
            for (const user of users) {
              await sendMessage(user.chat_id, `⏰ Напоминание! Через 10 минут начинается пара:\n${lesson.pairInfo} — ${lesson.lessonText}`);
            }
            await markReminderSent(group_name, todayStr, lesson.pairInfo);
            console.log(`✅ Напоминание о паре отправлено для группы ${group_name}: ${lesson.pairInfo}`);
          }
        }
      }
    } catch (err) {
      console.error(`❌ Ошибка отправки напоминаний для группы ${group_name}:`, err);
    }
  }
}