import { teachersByLetter } from '../services/groups.js';
import { config } from '../config.js';

export function getTeachersLettersKeyboard() {
  const letters = Object.keys(teachersByLetter).sort();
  const rows = [];
  for (let i = 0; i < letters.length; i += 4) {
    const row = letters.slice(i, i + 4).map(letter => ({
      type: 'callback',
      text: letter,
      payload: JSON.stringify({ action: 'teachers_by_letter', letter })
    }));
    rows.push(row);
  }
  rows.push([{
    type: 'callback',
    text: '🔙 Назад',
    payload: JSON.stringify({ action: 'back_to_other_menu' })
  }]);
  return rows;
}

export function buildTeachersByLetterKeyboard(page, letter) {
  const letterTeachers = teachersByLetter[letter] || [];
  const totalPages = Math.ceil(letterTeachers.length / config.teachersPerPage);
  const start = (page - 1) * config.teachersPerPage;
  const end = Math.min(start + config.teachersPerPage, letterTeachers.length);
  const pageTeachers = letterTeachers.slice(start, end);

  const rows = [];
  for (let i = 0; i < pageTeachers.length; i += 2) {
    const row = pageTeachers.slice(i, i + 2).map(t => ({
      type: 'callback',
      text: t.name,
      payload: JSON.stringify({ action: 'teacher_selected', index: t.index })
    }));
    rows.push(row);
  }

  const navRow = [];

  navRow.push({
    type: 'callback',
    text: '🔙 Назад',
    payload: JSON.stringify({ action: 'teachers_letters' })
  });

  if (totalPages > 1) {
    if (page > 1) {
      navRow.push({
        type: 'callback',
        text: '◀',
        payload: JSON.stringify({ action: 'teachers_page', letter, page: page - 1 })
      });
    }
    navRow.push({
      type: 'callback',
      text: `${page}/${totalPages}`,
      payload: JSON.stringify({ action: 'noop' })
    });
    if (page < totalPages) {
      navRow.push({
        type: 'callback',
        text: '▶',
        payload: JSON.stringify({ action: 'teachers_page', letter, page: page + 1 })
      });
    }
  }

  navRow.push({
    type: 'callback',
    text: '🏠 Главное меню',
    payload: JSON.stringify({ action: 'back_to_main' })
  });

  rows.push(navRow);
  return rows;
}
