import { groups } from '../services/groups.js';

export function getFarmGroups() {
  return groups.filter(g => g.name.includes('Школа Фермера'));
}

export function getSpo911Groups() {
  return groups.filter(g => g.name.includes('911 ПО'));
}
