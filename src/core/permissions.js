// src/core/permissions.js

export function getEnvAdminIds() {
  const raw = String(process.env.ADMIN_USER_ID || '');
  return raw.split(',').map(s => s.trim()).filter(Boolean).map(s => parseInt(s, 10)).filter(n => !isNaN(n));
}

export function isEnvAdmin(userId) {
  if (!userId) return false;
  return getEnvAdminIds().includes(parseInt(userId, 10));
}

export async function isAdmin(userId, getUserData) {
  if (!userId) return false;
  if (isEnvAdmin(userId)) return true;
  const user = await getUserData(userId);
  return user?.role === 'admin';
}

export async function isCurator(userId, getUserData) {
  if (!userId) return false;
  if (isEnvAdmin(userId)) return true;
  const user = await getUserData(userId);
  return user?.role === 'admin' || user?.role === 'curator' || user?.curator === true;
}