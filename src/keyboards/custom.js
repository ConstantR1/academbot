import { groups } from '../services/groups.js';
import { config } from '../config.js';

export function buildCustomGroupKeyboard(groupList, page, backAction) {
  const totalPages = Math.ceil(groupList.length / config.groupsPerPage);
  const start = (page - 1) * config.groupsPerPage;
  const end = Math.min(start + config.groupsPerPage, groupList.length);
  const pageGroups = groupList.slice(start, end);

  const rows = [];
  for (let i = 0; i < pageGroups.length; i += 3) {
    const row = pageGroups.slice(i, i + 3).map(g => ({
      type: 'callback',
      text: g.name,
      payload: JSON.stringify({ action: 'group', index: groups.indexOf(g) })
    }));
    rows.push(row);
  }

  const navRow = [];

  navRow.push({
    type: 'callback',
    text: '🔙 Назад',
    payload: JSON.stringify({ action: backAction })
  });

  if (totalPages > 1) {
    if (page > 1) {
      navRow.push({
        type: 'callback',
        text: '◀',
        payload: JSON.stringify({ action: 'custom_page', list: groupList.map(g => g.name), page: page - 1 })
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
        payload: JSON.stringify({ action: 'custom_page', list: groupList.map(g => g.name), page: page + 1 })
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
