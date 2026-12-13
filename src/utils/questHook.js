export async function completeQuestRemote(userId, questId) {
  try {
    const base = process.env.WEB_BASE_URL || process.env.MINIAPP_API || 'http://127.0.0.1:3000';
    const url = base.replace(/\/$/, '') + '/api/internal/quest-complete';
    await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': process.env.INTERNAL_API_SECRET || process.env.ADMIN_PASSWORD || ''
      },
      body: JSON.stringify({ userId: String(userId), questId })
    });
  } catch (e) {
    console.warn('quest-complete failed', e.message);
  }
}
