import { faculties, groups } from '../services/groups.js';
import { config } from '../config.js';

export function getMainFacultyList() {
  return Object.keys(faculties).filter(key => key !== 'farm' && key !== 'spo911');
}

export function buildFacultyGroupKeyboard(page, facultyId) {
  const facultyGroups = faculties[facultyId]?.groups || [];
  const totalPages = Math.ceil(facultyGroups.length / config.groupsPerPage);
  const start = (page - 1) * config.groupsPerPage;
  const end = Math.min(start + config.groupsPerPage, facultyGroups.length);
  const pageGroups = facultyGroups.slice(start, end);

  const rows = [];
  for (let i = 0; i < pageGroups.length; i += 3) {
    const row = pageGroups.slice(i, i + 3).map((g, idx) => ({
      type: 'callback',
      text: g.name,
      payload: JSON.stringify({ action: 'group', index: groups.indexOf(g) })
    }));
    rows.push(row);
  }

  const navRow = [
    { type: 'callback', text: '🔙 Назад', payload: JSON.stringify({ action: 'back_to_faculties' }) }
  ];
  if (totalPages > 1) {
    if (page > 1) navRow.push({ type: 'callback', text: '◀', payload: JSON.stringify({ action: 'faculty_page', faculty: facultyId, page: page - 1 }) });
    navRow.push({ type: 'callback', text: `${page}/${totalPages}`, payload: JSON.stringify({ action: 'noop' }) });
    if (page < totalPages) navRow.push({ type: 'callback', text: '▶', payload: JSON.stringify({ action: 'faculty_page', faculty: facultyId, page: page + 1 }) });
  }
  navRow.push({ type: 'callback', text: '🏠 Главное меню', payload: JSON.stringify({ action: 'back_to_main' }) });
  rows.push(navRow);
  return rows;
}
