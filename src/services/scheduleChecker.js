import { getDb, getScheduleHash, updateScheduleHash } from '../database.js';
import { groups } from './groups.js';
import { fetchScheduleData } from './schedule.js';
import { sendMessage } from '../utils.js';
import crypto from 'crypto';

function computeHash(data) {
  return crypto.createHash('md5').update(JSON.stringify(data)).digest('hex');
}

export async function checkScheduleUpdates() {
  console.log('🔄 Проверка обновлений расписания...');
  const db = getDb();
  const userGroups = await db.all('SELECT DISTINCT group_name FROM users WHERE group_name IS NOT NULL AND group_name != ""');
  if (userGroups.length === 0) return;

  for (const { group_name } of userGroups) {
    const group = groups.find(g => g.name === group_name);
    if (!group) continue;

    try {
      const scheduleData = await fetchScheduleData(group.url);
      if (!scheduleData) continue;

      const newHash = computeHash(scheduleData);
      const oldHash = await getScheduleHash(group_name);

      if (oldHash && oldHash !== newHash) {
        const users = await db.all('SELECT chat_id FROM users WHERE group_name = ? AND chat_id IS NOT NULL', group_name);
        for (const user of users) {
          await sendMessage(user.chat_id, `❄️ Внимание! Расписание для группы *${group_name}* обновилось. Используйте /group для просмотра актуальных данных.❄️`);
        }
        console.log(`✅ Уведомление об изменении расписания отправлено для группы ${group_name}`);
      }
      await updateScheduleHash(group_name, newHash);
    } catch (err) {
      console.error(`❌ Ошибка проверки расписания для группы ${group_name}:`, err);
    }
  }
}