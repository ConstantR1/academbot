// src/services/referral.js
import { getDb } from '../database.js';

export function makeRefCode(userId) {
  const core = Math.abs(parseInt(userId) || 0).toString(36).toUpperCase();
  return 'AK' + core.padStart(4, '0');
}

/** Применить код/payload реферала. Возвращает { ok, error?, bonus?, inviterId? } */
export async function applyReferralCode(userId, refCodeRaw) {
  const uid = parseInt(userId, 10);
  if (!uid || !refCodeRaw) return { ok: false, error: 'bad_args' };

  const db = getDb();
  try { await db.exec(`ALTER TABLE users ADD COLUMN referred_by INTEGER`); } catch (_) {}
  try { await db.exec(`ALTER TABLE users ADD COLUMN ref_code TEXT`); } catch (_) {}

  const user = await db.get('SELECT user_id, referred_by FROM users WHERE user_id = ?', uid);
  if (!user) return { ok: false, error: 'user_not_found' };
  if (user.referred_by != null && String(user.referred_by) !== '' && Number(user.referred_by) !== 0) {
    return { ok: false, error: 'already_used', already_used: true };
  }

  let raw = String(refCodeRaw).trim().toUpperCase();
  raw = raw.replace(/^START=/i, '').replace(/^REF_/i, '');

  let inviterId = null;
  if (/^AK[A-Z0-9]+$/.test(raw)) {
    const byCode = await db.get(
      "SELECT user_id FROM users WHERE UPPER(COALESCE(ref_code, '')) = ?",
      raw
    );
    if (byCode) inviterId = parseInt(byCode.user_id, 10);
    if (!inviterId) {
      const core = raw.slice(2).replace(/[^A-Z0-9]/g, '');
      const maybeId = parseInt(core, 36);
      if (!isNaN(maybeId) && maybeId > 0) {
        const byId = await db.get('SELECT user_id FROM users WHERE user_id = ?', maybeId);
        if (byId) inviterId = parseInt(byId.user_id, 10);
      }
    }
  }
  if (!inviterId && /^\d+$/.test(String(refCodeRaw).trim())) {
    const n = parseInt(String(refCodeRaw).trim(), 10);
    const byId = await db.get('SELECT user_id FROM users WHERE user_id = ?', n);
    if (byId) inviterId = parseInt(byId.user_id, 10);
  }

  if (!inviterId) return { ok: false, error: 'not_found' };
  if (inviterId === uid) return { ok: false, error: 'self' };

  const inviterFull = await db.get('SELECT user_id, referred_by FROM users WHERE user_id = ?', inviterId);
  if (!inviterFull) return { ok: false, error: 'not_found' };
  if (inviterFull.referred_by != null && parseInt(inviterFull.referred_by, 10) === uid) {
    return { ok: false, error: 'own_referral' };
  }

  await db.run(
    'UPDATE users SET referred_by = ?, coins = COALESCE(coins, 0) + 50 WHERE user_id = ? AND (referred_by IS NULL OR referred_by = 0)',
    inviterId, uid
  );
  const check = await db.get('SELECT referred_by FROM users WHERE user_id = ?', uid);
  if (check?.referred_by == null || Number(check.referred_by) === 0) {
    await db.run('UPDATE users SET referred_by = ?, coins = COALESCE(coins, 0) + 50 WHERE user_id = ?', inviterId, uid);
  }
  const check2 = await db.get('SELECT referred_by FROM users WHERE user_id = ?', uid);
  if (!check2?.referred_by) return { ok: false, error: 'save_failed' };
  if (Number(check2.referred_by) !== inviterId) {
    return { ok: false, error: 'already_used', already_used: true };
  }

  await db.run('UPDATE users SET coins = COALESCE(coins, 0) + 100 WHERE user_id = ?', inviterId);
  try {
    await db.run('INSERT INTO coin_transactions (user_id, amount, reason) VALUES (?, 50, ?)', uid, 'Бонус за код дружбы');
    await db.run('INSERT INTO coin_transactions (user_id, amount, reason) VALUES (?, 100, ?)', inviterId, 'Бонус за приглашение друга');
  } catch (_) {}

  console.log('[REF] applied', { uid, inviterId, source: 'shared' });
  return { ok: true, bonus: 50, inviterBonus: 100, inviterId, referred_by: inviterId };
}
