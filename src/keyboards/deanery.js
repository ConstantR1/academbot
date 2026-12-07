import { config } from '../config.js';

export function buildStudentsKeyboard(students, page) {
  const totalPages = Math.ceil(students.length / config.studentsPerPage);
  const start = (page - 1) * config.studentsPerPage;
  const end = Math.min(start + config.studentsPerPage, students.length);
  const pageStudents = students.slice(start, end);

  const rows = [];
  for (let i = 0; i < pageStudents.length; i += 2) {
    const row = pageStudents.slice(i, i + 2).map(s => ({
      type: 'callback',
      text: s.name,
      payload: JSON.stringify({ action: 'student_selected', userId: s.userId })
    }));
    rows.push(row);
  }

  const navRow = [
    { type: 'callback', text: '📢 Разослать всей группе', payload: JSON.stringify({ action: 'broadcast_all' }) }
  ];
  if (totalPages > 1) {
    if (page > 1) navRow.push({ type: 'callback', text: '◀', payload: JSON.stringify({ action: 'student_page', page: page - 1 }) });
    navRow.push({ type: 'callback', text: `${page}/${totalPages}`, payload: JSON.stringify({ action: 'noop' }) });
    if (page < totalPages) navRow.push({ type: 'callback', text: '▶', payload: JSON.stringify({ action: 'student_page', page: page + 1 }) });
  }
  navRow.push({ type: 'callback', text: '🔙 Назад', payload: JSON.stringify({ action: 'dean_broadcast' }) });
  rows.push(navRow);
  return rows;
}
