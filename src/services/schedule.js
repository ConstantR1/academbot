// src/services/schedule.js – с retry и поддержкой новой разметки
import fetch from 'node-fetch';
import { parse } from 'node-html-parser';

/**
 * Обёртка над fetch с retry и таймаутом
 */
async function fetchWithRetry(url, options = {}, maxRetries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000); // 15 секунд
      const res = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
          ...(options.headers || {})
        }
      });
      clearTimeout(timeout);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (e) {
      lastError = e;
      console.warn(`[SCHEDULE] Попытка ${attempt}/${maxRetries} не удалась: ${e.message}`);
      if (attempt < maxRetries) {
        // Экспоненциальная задержка: 1с, 2с, 4с
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt - 1)));
      }
    }
  }
  throw lastError;
}

/**
 * Парсит HTML расписания группы
 */
export async function fetchScheduleData(groupUrl) {
  try {
    const res = await fetchWithRetry(groupUrl);
    const html = await res.text();
    const root = parse(html);

    // Пытаемся найти основную таблицу расписания
    // Может быть table.inf, а может быть другой селектор
    let table = root.querySelector('table.inf');
    
    // Если не нашли по классу inf, ищем по id или другим признакам
    if (!table) {
      table = root.querySelector('table#scheduleTable');
    }
    if (!table) {
      // Ищем любую таблицу, содержащую расписание
      const tables = root.querySelectorAll('table');
      for (const t of tables) {
        if (t.text.includes('Пара') || t.text.includes('Дисциплина') || t.text.includes('Преподаватель')) {
          table = t;
          break;
        }
      }
    }

    if (!table) {
      console.error(`[SCHEDULE] Не найдена таблица расписания на странице ${groupUrl}`);
      return null;
    }

    // Удаляем скрипты и стили
    table.querySelectorAll('script, style, a[href*="top.list.ru"]').forEach(el => el.remove());

    const rows = table.querySelectorAll('tr');
    const schedule = [];
    let i = 0;

    while (i < rows.length) {
      const row = rows[i];
      const cells = row.querySelectorAll('td, th');
      if (cells.length === 0) {
        i++;
        continue;
      }

      const firstCell = cells[0];
      const firstClass = firstCell.classNames || '';
      const firstText = firstCell.text.trim();

      // Проверяем, является ли это заголовком дня (hd с rowspan)
      const isDayHeader = firstClass.includes('hd') && firstCell.hasAttribute('rowspan');

      if (isDayHeader) {
        const rowspan = parseInt(firstCell.getAttribute('rowspan')) || 0;
        const dateText = firstText.split('\n')[0].trim();

        const lessons = [];

        // Первая строка дня (та, что с rowspan) может содержать первую пару
        if (cells.length >= 2) {
          const pairInfo = cells[1].text.replace(/\s+/g, ' ').trim();
          let lessonText = null;
          for (let k = 2; k < cells.length; k++) {
            const cell = cells[k];
            if (cell.classNames.includes('ur') || cell.querySelector('a.z0, a.z1, a.z2, a.z3')) {
              lessonText = cell.text.replace(/\s+/g, ' ').trim();
              break;
            }
          }
          if (lessonText && pairInfo) lessons.push({ pairInfo, lessonText });
        }

        // Остальные строки с парами этого дня
        for (let j = 1; j < rowspan; j++) {
          const pairRow = rows[i + j];
          if (!pairRow) break;
          const pairCells = pairRow.querySelectorAll('td, th');
          if (pairCells.length === 0) continue;

          const pairInfo = pairCells[0].text.replace(/\s+/g, ' ').trim();
          if (!pairInfo) continue;

          let lessonText = null;
          for (let k = 1; k < pairCells.length; k++) {
            const cell = pairCells[k];
            if (cell.classNames.includes('ur') || cell.querySelector('a.z0, a.z1, a.z2, a.z3')) {
              lessonText = cell.text.replace(/\s+/g, ' ').trim();
              break;
            }
          }
          if (lessonText) lessons.push({ pairInfo, lessonText });
        }

        schedule.push({ date: dateText, lessons });
        i += rowspan;
      } else {
        i++;
      }
    }

    return schedule;
  } catch (err) {
    console.error(`❌ Ошибка парсинга расписания (${groupUrl}):`, err.message);
    return null;
  }
}

export function formatScheduleByPeriod(scheduleData, groupName, period) {
  if (!scheduleData || scheduleData.length === 0) {
    return `❄️ Расписание для группы ❄️*${groupName}*:\nНет данных.`;
  }

  const parseDate = (dateStr) => {
    const [day, month, year] = dateStr.split('.').map(Number);
    return new Date(year, month - 1, day);
  };

  const now = new Date();
  const todayStr = now.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' }).replace(/\//g, '.');
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const tomorrowStr = tomorrow.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' }).replace(/\//g, '.');
  const weekEnd = new Date(now);
  weekEnd.setDate(now.getDate() + 6);

  let filteredDays = [];

  if (period === 'today') {
    filteredDays = scheduleData.filter(day => day.date.startsWith(todayStr));
  } else if (period === 'tomorrow') {
    filteredDays = scheduleData.filter(day => day.date.startsWith(tomorrowStr));
  } else {
    const todayDate = parseDate(todayStr);
    filteredDays = scheduleData.filter(day => {
      const dayDateStr = day.date.split(' ')[0];
      const dayDate = parseDate(dayDateStr);
      return dayDate && dayDate >= todayDate && dayDate <= weekEnd;
    });
  }

  if (filteredDays.length === 0) {
    if (period === 'today') return `❄️ Расписание для группы ❄️*${groupName}* на сегодня:\nНет занятий.`;
    if (period === 'tomorrow') return `❄️Расписание для группы ❄️*${groupName}* на завтра:\nНет занятий.`;
    return `❄️ Расписание для группы ❄️*${groupName}* на неделю:\nНет занятий.`;
  }

  let result = `❄️ Расписание для группы ❄️*${groupName}*`;
  if (period === 'today') result += ' на сегодня';
  else if (period === 'tomorrow') result += ' на завтра';
  else result += ' на текущую неделю';
  result += ':\n\n';

  for (const day of filteredDays) {
    result += `❄️ ${day.date}\n`;
    if (day.lessons.length === 0) {
      result += '   Нет занятий\n';
    } else {
      for (const lesson of day.lessons) {
        result += `   ${lesson.pairInfo} — ${lesson.lessonText}\n`;
      }
    }
    result += '\n';
  }
  return result.trim();
}

export function formatTeacherSchedule(scheduleData, teacherName, period) {
  if (!scheduleData || scheduleData.length === 0) {
    return `❄️ Расписание для преподавателя ❄️*${teacherName}*:\nНет данных.`;
  }

  const parseDate = (dateStr) => {
    const [day, month, year] = dateStr.split('.').map(Number);
    return new Date(year, month - 1, day);
  };

  const now = new Date();
  const todayStr = now.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' }).replace(/\//g, '.');
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  const tomorrowStr = tomorrow.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' }).replace(/\//g, '.');
  const weekEnd = new Date(now);
  weekEnd.setDate(now.getDate() + 6);

  let filteredDays = [];

  if (period === 'today') {
    filteredDays = scheduleData.filter(day => day.date.startsWith(todayStr));
  } else if (period === 'tomorrow') {
    filteredDays = scheduleData.filter(day => day.date.startsWith(tomorrowStr));
  } else {
    const todayDate = parseDate(todayStr);
    filteredDays = scheduleData.filter(day => {
      const dayDateStr = day.date.split(' ')[0];
      const dayDate = parseDate(dayDateStr);
      return dayDate && dayDate >= todayDate && dayDate <= weekEnd;
    });
  }

  if (filteredDays.length === 0) {
    if (period === 'today') return `❄️ Расписание для преподавателя ❄️*${teacherName}* на сегодня:\nНет занятий.`;
    if (period === 'tomorrow') return `❄️ Расписание для преподавателя ❄️*${teacherName}* на завтра:\nНет занятий.`;
    return `❄️ Расписание для преподавателя ❄️*${teacherName}* на неделю:\nНет занятий.`;
  }

  let result = `❄️ Расписание для преподавателя ❄️*${teacherName}*`;
  if (period === 'today') result += ' на сегодня';
  else if (period === 'tomorrow') result += ' на завтра';
  else result += ' на текущую неделю';
  result += ':\n\n';

  for (const day of filteredDays) {
    result += `❄️ ${day.date}\n`;
    if (day.lessons.length === 0) {
      result += '   Нет занятий\n';
    } else {
      for (const lesson of day.lessons) {
        let subject = lesson.lessonText;
        const parenIndex = subject.indexOf('(');
        if (parenIndex !== -1) {
          subject = subject.substring(0, parenIndex).trim();
        }
        result += `   ${lesson.pairInfo} — ${subject}\n`;
      }
    }
    result += '\n';
  }
  return result.trim();
}