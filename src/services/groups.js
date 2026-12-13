// src/services/groups.js – с retry и поддержкой новой разметки
import fetch from 'node-fetch';
import { parse } from 'node-html-parser';

export let groups = [];
export const faculties = {};
export let teachers = [];
export const teachersByLetter = {};

// Базовый URL для расписания – вынести в config
const BASE_URL = process.env.SCHEDULE_BASE_URL || 'https://kgsxa.ru/images/files/raspisanie_2026-2027_1/www/';

async function fetchWithRetry(url, maxRetries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 15000);
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8'
        }
      });
      clearTimeout(timeout);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res;
    } catch (e) {
      lastError = e;
      console.warn(`[GROUPS] Попытка ${attempt}/${maxRetries} не удалась: ${e.message}`);
      if (attempt < maxRetries) {
        await new Promise(r => setTimeout(r, 1000 * Math.pow(2, attempt - 1)));
      }
    }
  }
  throw lastError;
}

export async function loadGroups() {
  try {
    console.log('⏳ Загружаем список групп...');
    const res = await fetchWithRetry(`${BASE_URL}cg.htm`);
    const html = await res.text();
    const root = parse(html);
    const rows = root.querySelectorAll('tr');
    groups = [];
    for (let key in faculties) delete faculties[key];

    rows.forEach(row => {
      const cells = row.querySelectorAll('td');
      if (cells.length < 2) return;
      const link = cells[1].querySelector('a');
      if (!link) return;

      let url = link.getAttribute('href');
      if (url && !url.startsWith('http')) {
        url = url.startsWith('/') ? url.slice(1) : url;
        url = BASE_URL + url;
      }

      const groupName = link.text.trim();
      let facultyId;

      if (groupName.includes('Школа Фермера')) {
        facultyId = 'farm';
      } else if (groupName.includes('911 ПО')) {
        facultyId = 'spo911';
      } else {
        const firstChar = groupName.charAt(0);
        if (firstChar >= '2' && firstChar <= '8') {
          facultyId = firstChar;
        } else {
          facultyId = 'other';
        }
      }

      groups.push({ name: groupName, url, faculty: facultyId });

      if (!faculties[facultyId]) {
        let facultyName;
        switch (facultyId) {
          case '2': facultyName = 'Экономический факультет'; break;
          case '3': facultyName = 'Архитектурно-строительный факультет'; break;
          case '4': facultyName = 'Факультет агробизнеса'; break;
          case '5': facultyName = 'Факультет ветеринарной медицины и зоотехнии'; break;
          case '6': facultyName = 'Инженерно-технологический факультет'; break;
          case '7': facultyName = 'Электроэнергетический факультет'; break;
          case '8': facultyName = 'Аспирантура'; break;
          case 'farm': facultyName = 'Школа фермерства'; break;
          case 'spo911': facultyName = '911 ПО'; break;
          case 'other': facultyName = 'Другое'; break;
          default: facultyName = `Факультет ${facultyId}`;
        }
        faculties[facultyId] = { name: facultyName, groups: [] };
      }
      faculties[facultyId].groups.push(groups[groups.length - 1]);
    });

    if (!faculties['other']) {
      faculties['other'] = { name: 'Другое', groups: [] };
    }

    console.log(`✅ Загружено групп: ${groups.length}`);
    console.log('📚 Факультеты:', Object.keys(faculties).map(id => faculties[id].name));
  } catch (err) {
    console.error('❌ Ошибка загрузки групп:', err.message);
    groups = [];
  }
}

export async function loadTeachers() {
  try {
    console.log('⏳ Загружаем список преподавателей...');
    const res = await fetchWithRetry(`${BASE_URL}cp.htm`);
    const html = await res.text();
    const root = parse(html);
    const rows = root.querySelectorAll('tr');
    teachers = [];
    for (let key in teachersByLetter) delete teachersByLetter[key];

    rows.forEach(row => {
      const cells = row.querySelectorAll('td');
      if (cells.length < 2) return;
      const link = cells[1].querySelector('a');
      if (!link) return;

      let url = link.getAttribute('href');
      if (url && !url.startsWith('http')) {
        url = url.startsWith('/') ? url.slice(1) : url;
        url = BASE_URL + url;
      }

      const teacherName = link.text.trim();
      if (!teacherName || teacherName.startsWith('*') || teacherName.includes('Вакансия')) return;

      teachers.push({ name: teacherName, url });

      const firstLetter = teacherName.charAt(0).toUpperCase();
      if (!teachersByLetter[firstLetter]) teachersByLetter[firstLetter] = [];
      teachersByLetter[firstLetter].push({ name: teacherName, url, index: teachers.length - 1 });
    });

    console.log(`✅ Загружено преподавателей: ${teachers.length}`);
    console.log('📚 Доступные буквы:', Object.keys(teachersByLetter).sort().join(', '));
  } catch (err) {
    console.error('❌ Ошибка загрузки преподавателей:', err.message);
    teachers = [];
  }
}