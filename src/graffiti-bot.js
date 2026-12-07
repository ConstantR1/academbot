/**
 * СтопГраффити — бот для MAX
 *
 * - сценарии: новые сообщения (botReply)
 * - info/about/doctor + админка: edit (botEdit)
 * - фото хранятся как {token, url}, в карточке заявки — вложениями
 */
import 'dotenv/config';
import {
  Bot,
  Keyboard,
  session,
  ScenarioEngine,
  defineScenario,
  transition,
} from '@maxhub/max-bot-api';
import fs from 'fs/promises';
import path from 'path';

// ====================== КОНФИГ ======================
const GRAFFITI_BOT_TOKEN = process.env.GRAFFITI_BOT_TOKEN;
const ADMIN_IDS = (process.env.GRAFFITI_ADMIN_IDS || '')
  .split(',')
  .map(id => id.trim())
  .filter(Boolean)
  .map(Number);

const WEBHOOK_DOMAIN = process.env.GRAFFITI_WEBHOOK_DOMAIN || 'https://max.kgsxa.ru';
const WEBHOOK_SECRET = process.env.GRAFFITI_WEBHOOK_SECRET || 'graffiti_secret_key';
const PORT = Number(process.env.GRAFFITI_PORT) || 4001;

if (!GRAFFITI_BOT_TOKEN) throw new Error('GRAFFITI_BOT_TOKEN не указан в .env');

console.log('[BOOT] ADMIN_IDS =', ADMIN_IDS);
console.log('[BOOT] DOMAIN =', WEBHOOK_DOMAIN, 'PORT =', PORT);

// ====================== ФАЙЛЫ ======================
const USERS_FILE = path.join(process.cwd(), 'data', 'graffiti_users.json');
const REPORTS_FILE = path.join(process.cwd(), 'data', 'graffiti_reports.json');
await fs.mkdir(path.dirname(USERS_FILE), { recursive: true }).catch(() => {});

async function loadJson(file, fallback = []) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

async function saveJson(file, data) {
  await fs.writeFile(file, JSON.stringify(data, null, 2), 'utf8');
}

async function saveUser(user) {
  if (!user?.user_id) return;
  const users = await loadJson(USERS_FILE, []);
  const existing = users.find(u => u.user_id === user.user_id);
  if (existing) {
    existing.name = user.name || user.first_name || existing.name;
    existing.username = user.username || existing.username;
    existing.lastSeen = new Date().toISOString();
  } else {
    users.push({
      user_id: user.user_id,
      name: user.name || user.first_name || null,
      username: user.username || null,
      firstSeen: new Date().toISOString(),
      lastSeen: new Date().toISOString(),
    });
  }
  await saveJson(USERS_FILE, users);
}

async function getAllUsers() {
  return loadJson(USERS_FILE, []);
}

async function saveReport(report) {
  const reports = await loadJson(REPORTS_FILE, []);
  const newReport = {
    ...report,
    id: Date.now(),
    status: 'new',
    adminComment: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  reports.push(newReport);
  await saveJson(REPORTS_FILE, reports);
  console.log('[REPORT] saved', newReport.id, newReport.type);
  return newReport;
}

async function getAllReports() {
  return loadJson(REPORTS_FILE, []);
}

async function updateReportStatus(id, status, adminComment = '') {
  const reports = await loadJson(REPORTS_FILE, []);
  const report = reports.find(r => r.id === Number(id));
  if (!report) return null;
  report.status = status;
  report.adminComment = adminComment;
  report.updatedAt = new Date().toISOString();
  await saveJson(REPORTS_FILE, reports);
  return report;
}

// ====================== ПРИЧИНЫ / КЛАВИАТУРЫ ======================
const REASONS = [
  { id: 'drugs', text: 'Признаки пропаганды наркотиков' },
  { id: 'child_porn', text: 'Признаки детской порнографии' },
  { id: 'extremism', text: 'Судебное решение, экстремизм' },
  { id: 'suicide', text: 'Признаки призыва к самоубийству' },
  { id: 'gambling', text: 'Азартные игры' },
  { id: 'alcohol', text: 'Продажа алкоголя в сети «Интернет»' },
  { id: 'medicine', text: 'Незаконная продажа лекарств' },
  { id: 'weapons', text: 'Взрывчатые вещества и оружие' },
  { id: 'lgbt_pedo', text: 'ЛГБТ, педофилия и смена пола' },
  { id: 'bypass', text: 'Средство обхода блокировки' },
  { id: 'antinatal', text: 'Призывы к отказу от деторождения' },
];

function reasonsKeyboard() {
  const buttons = REASONS.map(r => [Keyboard.button.callback(r.text, `reason:${r.id}`)]);
  buttons.push([Keyboard.button.callback('◀️ Назад', 'menu:main')]);
  return Keyboard.inlineKeyboard(buttons);
}

function mainMenuKeyboard(userId) {
  const rows = [
    [Keyboard.button.callback('🚨 Сообщить о наркограффити', 'menu:graffiti')],
    [Keyboard.button.callback('🌐 Сообщить о подозрительном сайте', 'menu:site')],
    [Keyboard.button.callback('📚 Полезные материалы', 'menu:info')],
    [Keyboard.button.callback('🩺 Запись к наркологу', 'menu:doctor')],
    [Keyboard.button.callback('ℹ️ О боте', 'menu:about')],
  ];
  if (isAdmin(userId)) {
    rows.push([Keyboard.button.callback('🔐 Админ-панель', 'adm:main')]);
  }
  return Keyboard.inlineKeyboard(rows);
}

function backToMenuKeyboard() {
  return Keyboard.inlineKeyboard([[Keyboard.button.callback('◀️ В главное меню', 'menu:main')]]);
}

function cancelKeyboard() {
  return Keyboard.inlineKeyboard([[Keyboard.button.callback('❌ Отменить', 'cancel')]]);
}

function donePhotosKeyboard() {
  return Keyboard.inlineKeyboard([
    [Keyboard.button.callback('✅ Готово, отправить заявку', 'photos:done')],
    [Keyboard.button.callback('❌ Отменить', 'cancel')],
  ]);
}

const TEXTS = {
  welcome: `👋 Добро пожаловать!\n\nЭтот бот помогает бороться с уличной рекламой наркотиков и распространением запрещённого контента.\n\nВыберите действие:`,
  about: `ℹ️ **О боте**\n\nБот создан для оперативного и анонимного сообщения о:\n• наркограффити на зданиях и инфраструктуре\n• подозрительных сайтах и группах\n\nВсе сообщения обрабатываются ответственными службами.`,
  info: `📚 **Полезные материалы**\n\n• Антинаркотическая профилактика\n• Реабилитационные центры\n• Контакты наркологической службы\n\n📞 Горячая линия: 8-800-xxx-xx-xx`,
  doctor: `🩺 **Запись к врачу-наркологу**\n\nТелефон: 8-800-xxx-xx-xx\nСайт: https://example.ru`,
  graffitiStart: `🚨 **Сообщение о наркограффити**\n\nПожалуйста, отправьте **точный адрес** (улица, дом, ориентир).`,
  graffitiPhoto: `Теперь пришлите **фото** наркограффити.\n\nМожно несколько. Когда закончите — нажмите «Готово».`,
  siteStart: `🌐 **Сообщение о подозрительном сайте / группе**\n\nПришлите ссылку на ресурс.`,
  chooseReason: `Уточните, какую противоправную информацию содержит ресурс.\nВыберите из списка:`,
  thankGraffiti: (address, photosCount) =>
    `Благодарим Вас! Сообщение о наркограффити принято.\n\nПередана информация:\nАдрес: ${address}\nФото: ${photosCount} шт.\n\nМатериалы будут проверены и переданы в уполномоченные органы.`,
  thankSite: (link, reasonText) =>
    `Благодарим Вас! Сообщение о подозрительном ресурсе принято.\n\nПередана информация:\nСсылка: ${link}\nПричина: ${reasonText}\n\nМатериалы будут проверены и переданы для блокировки в уполномоченные органы.`,
};

// ====================== УТИЛИТЫ ======================
function userName(ctx) {
  const u = ctx.user || {};
  return `${u.user_id ?? '—'} (${u.name || u.first_name || u.username || 'без имени'})`;
}

function isAdmin(userId) {
  return userId != null && ADMIN_IDS.includes(Number(userId));
}

function cancelActiveScenario(ctx) {
  try {
    console.log('[SCENARIO] cancel →', ctx.scenario?.cancel?.());
  } catch (e) {
    console.log('[SCENARIO] cancel error', e.message);
  }
}

function extractMid(msg) {
  if (!msg) return null;
  return msg.body?.mid || msg.message?.body?.mid || msg.mid || msg.message_id || null;
}

/** Вложения-картинки из сохранённых фото заявки */
function photoAttachments(photos = []) {
  const out = [];
  for (const p of photos) {
    if (!p) continue;
    if (typeof p === 'string') {
      // старый формат — только token
      out.push({ type: 'image', payload: { token: p } });
      continue;
    }
    if (p.token) {
      out.push({ type: 'image', payload: { token: p.token } });
    } else if (p.url) {
      // если токена нет — пробуем url (может не принять API)
      out.push({ type: 'image', payload: { url: p.url } });
    }
  }
  return out;
}

/** Новое сообщение (сценарии) */
async function botReply(ctx, text, opts = {}) {
  const sent = await ctx.reply(text, opts);
  const mid = extractMid(sent);
  if (mid) ctx.session.lastBotMid = mid;
  console.log('[botReply]', mid);
  return sent;
}

/** Edit текущего/последнего (info, about, doctor, админка) */
async function botEdit(ctx, text, opts = {}) {
  const callbackMid = ctx.updateType === 'message_callback' ? ctx.message?.body?.mid : null;
  const mid = callbackMid || ctx.session?.lastBotMid;
  if (mid) {
    try {
      await ctx.api.editMessage(mid, { text, ...opts });
      ctx.session.lastBotMid = mid;
      console.log('[botEdit] edited', mid);
      return { body: { mid } };
    } catch (e) {
      console.log('[botEdit] fail:', e.message);
    }
  }
  return botReply(ctx, text, opts);
}

function logCtx(tag, ctx) {
  console.log(`[${tag}]`, {
    type: ctx.updateType,
    userId: ctx.user?.user_id,
    text: (ctx.message?.body?.text || '').slice(0, 50),
    cb: ctx.callback?.payload || null,
    graffiti: ctx.session?.graffiti || null,
    site: ctx.session?.site || null,
  });
}

function adminOnly(handler) {
  return async (ctx, ...rest) => {
    const uid = ctx.user?.user_id;
    console.log('[ADMIN ONLY]', { uid, ADMIN_IDS, ok: isAdmin(uid) });
    if (!isAdmin(uid)) {
      try {
        await ctx.answerOnCallback({ notification: 'Доступ запрещён' });
      } catch {}
      try {
        await botEdit(ctx, `Нет доступа.\nВаш id: ${uid}\nАдмины: ${ADMIN_IDS.join(', ') || '—'}`);
      } catch {}
      return;
    }
    return handler(ctx, ...rest);
  };
}

// ====================== СЦЕНАРИИ ======================
const graffitiScenario = defineScenario()({
  id: 'graffiti',
  initialStep: 'ask-address',
  idleTimeoutMs: 15 * 60 * 1000,
  createData: () => ({ photos: [] }),
  steps: {
    'ask-address': async ({ ctx }) => {
      logCtx('STEP ask-address', ctx);
      await botReply(ctx, TEXTS.graffitiStart, { attachments: [cancelKeyboard()] });
      return transition.goto('wait-address');
    },
    'wait-address': async ({ ctx }) => {
      logCtx('STEP wait-address', ctx);
      if (ctx.updateType === 'message_callback') return transition.stay();

      const text = ctx.message?.body?.text?.trim();
      if (!text || text.length < 5) {
        await botReply(ctx, 'Адрес слишком короткий. Укажите подробнее.', {
          attachments: [cancelKeyboard()],
        });
        return transition.stay();
      }
      if (
        text.startsWith('👋') ||
        text.startsWith('🚨') ||
        text.startsWith('Благодарим') ||
        text.startsWith('Теперь пришлите')
      ) {
        return transition.stay();
      }

      ctx.session.graffiti = { address: text, photos: [] };
      console.log('[SCENARIO] address saved:', text);

      await botReply(ctx, TEXTS.graffitiPhoto, { attachments: [donePhotosKeyboard()] });
      return transition.goto('collect-photos', { address: text, photos: [] });
    },
    'collect-photos': async ({ ctx, data }) => {
      logCtx('STEP collect-photos', ctx);
      if (ctx.updateType === 'message_callback') return transition.stay();

      const attachments = ctx.message?.body?.attachments || [];
      const images = attachments.filter(
        a => a.type === 'image' || a.type === 'photo' || a.type === 'file'
      );
      console.log('[PHOTO] raw', images.map(a => a.payload));
      if (images.length === 0) return transition.stay();

      const newItems = images
        .map(p => ({
          token: p.payload?.token || null,
          url: p.payload?.url || null,
          photo_id: p.payload?.photo_id || null,
        }))
        .filter(p => p.token || p.url);

      const address = data.address || ctx.session?.graffiti?.address;
      const updated = [...(data.photos || ctx.session?.graffiti?.photos || []), ...newItems];

      ctx.session.graffiti = { address, photos: updated };
      console.log('[PHOTO] total', updated.length, 'address', address);

      await botReply(
        ctx,
        `✅ Получено фото: ${updated.length}\nМожете прислать ещё или нажмите «Готово».`,
        { attachments: [donePhotosKeyboard()] }
      );
      return transition.goto('collect-photos', { address, photos: updated });
    },
  },
});

const siteScenario = defineScenario()({
  id: 'site',
  initialStep: 'ask-link',
  idleTimeoutMs: 10 * 60 * 1000,
  createData: () => ({}),
  steps: {
    'ask-link': async ({ ctx }) => {
      logCtx('STEP ask-link', ctx);
      await botReply(ctx, TEXTS.siteStart, { attachments: [cancelKeyboard()] });
      return transition.goto('wait-link');
    },
    'wait-link': async ({ ctx }) => {
      logCtx('STEP wait-link', ctx);
      if (ctx.updateType === 'message_callback') return transition.stay();

      const text = ctx.message?.body?.text?.trim();
      if (!text || (!text.includes('http') && !text.includes('.'))) {
        await botReply(ctx, 'Похоже, это не ссылка. Пришлите корректный URL.', {
          attachments: [cancelKeyboard()],
        });
        return transition.stay();
      }
      if (text.startsWith('👋') || text.startsWith('🌐') || text.startsWith('Благодарим')) {
        return transition.stay();
      }

      ctx.session.site = { link: text };
      console.log('[SCENARIO] link saved:', text);

      await botReply(ctx, TEXTS.chooseReason, { attachments: [reasonsKeyboard()] });
      return transition.goto('wait-reason', { link: text });
    },
    'wait-reason': async ({ ctx }) => {
      logCtx('STEP wait-reason', ctx);
      return transition.stay();
    },
  },
});

const bot = new Bot(GRAFFITI_BOT_TOKEN);
const scenarios = new ScenarioEngine();
scenarios.register(graffitiScenario);
scenarios.register(siteScenario);

// ====================== УВЕДОМЛЕНИЯ ======================
async function notifyAdmins(ctx, data) {
  let text = '';
  const attachments = [];

  if (data.type === 'graffiti') {
    text = `🚨 Новая заявка #${data.id || ''}\n\nАдрес: ${data.address}\nФото: ${data.photosCount}\nОт: ${data.userId}`;
    const imgs = photoAttachments(data.photos || []);
    attachments.push(...imgs);
  } else {
    const reasonText = REASONS.find(r => r.id === data.reason)?.text || data.reason;
    text = `🌐 Новая заявка #${data.id || ''}\n\nСсылка: ${data.link}\nПричина: ${reasonText}\nОт: ${data.userId}`;
  }

  if (data.id) {
    attachments.push(
      Keyboard.inlineKeyboard([
        [Keyboard.button.callback('📂 Открыть заявку', `adm:r:${data.id}:a:0`)],
      ])
    );
  }

  for (const adminId of ADMIN_IDS) {
    try {
      await ctx.api.sendMessageToUser(
        adminId,
        text,
        attachments.length ? { attachments } : undefined
      );
      console.log('[NOTIFY] admin', adminId, 'ok', 'imgs', data.photosCount || 0);
    } catch (e) {
      console.error('[NOTIFY] admin', adminId, e.message);
    }
  }
}

async function notifyUserAboutStatus(botApi, userId, report) {
  const statusText = {
    in_progress: '🔄 Ваша заявка взята в работу',
    done: '✅ Ваша заявка выполнена',
    rejected: '❌ Ваша заявка отклонена',
  }[report.status];
  if (!statusText) return;

  let message = `${statusText}\n\n`;
  if (report.type === 'graffiti') message += `Адрес: ${report.address}`;
  else message += `Ссылка: ${report.link}`;
  if (report.adminComment) message += `\n\nКомментарий: ${report.adminComment}`;

  try {
    await botApi.sendMessageToUser(userId, message);
  } catch (e) {
    console.error('[NOTIFY user]', e.message);
  }
}

// ====================== MIDDLEWARE ======================
bot.on('bot_started', async ctx => {
  cancelActiveScenario(ctx);
  if (ctx.session) {
    ctx.session.graffiti = null;
    ctx.session.site = null;
    ctx.session.lastBotMid = null;
  }
  if (ctx.user) await saveUser(ctx.user);
  await botReply(ctx, TEXTS.welcome, {
    attachments: [mainMenuKeyboard(ctx.user?.user_id)],
  });
});


bot.use(async (ctx, next) => {
  const ts = new Date().toISOString();
  const who = userName(ctx);
  const kind = ctx.updateType || '?';
  const text = (ctx.message?.body?.text || '').slice(0, 50);
  const cb = ctx.callback?.payload || '';
  console.log(`[IN] ${ts} | ${who} | type=${kind} | text="${text}" | cb="${cb}"`);
  try {
    await next();
  } catch (e) {
    console.error(`[ERR] ${who} |`, e);
    try {
      await botReply(ctx, 'Произошла ошибка. Попробуйте ещё раз.');
    } catch {}
  }
});

bot.use(session({ defaultSession: () => ({}) }));

// ====================== АДМИН UI ======================
const CODE2NAME = { a: 'all', n: 'new', p: 'in_progress', d: 'done', r: 'rejected' };
const NAME2CODE = Object.fromEntries(Object.entries(CODE2NAME).map(([c, n]) => [n, c]));
const STATUS_LABELS = {
  new: '🆕 Новая',
  in_progress: '🔄 В работе',
  done: '✅ Выполнено',
  rejected: '❌ Отклонено',
};
const FILTER_LABELS = {
  all: 'Все',
  new: 'Новые',
  in_progress: 'В работе',
  done: 'Выполнено',
  rejected: 'Отклонено',
};

function adminMainKeyboard() {
  return Keyboard.inlineKeyboard([
    [Keyboard.button.callback('📋 Заявки', 'adm:reports:a:0')],
    [Keyboard.button.callback('👥 Пользователи', 'adm:users:0')],
    [Keyboard.button.callback('📊 Статистика', 'adm:stats')],
    [Keyboard.button.callback('📢 Рассылка', 'adm:broadcast')],
    [Keyboard.button.callback('👤 Режим пользователя', 'adm:usermode')],
  ]);
}

function adminReportsKeyboard(filterCode, page, reports) {
  const PER_PAGE = 6;
  const buttons = [];
  const totalPages = Math.max(1, Math.ceil(reports.length / PER_PAGE));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const slice = reports.slice(safePage * PER_PAGE, safePage * PER_PAGE + PER_PAGE);

  for (const r of slice) {
    const typeEmoji = r.type === 'graffiti' ? '🚨' : '🌐';
    const stEmoji = { new: '🆕', in_progress: '🔄', done: '✅', rejected: '❌' }[r.status] || '';
    const short = (r.type === 'graffiti' ? r.address : r.link) || '';
    const preview = short.length > 22 ? short.slice(0, 22) + '…' : short;
    buttons.push([
      Keyboard.button.callback(
        `${typeEmoji} #${r.id} ${stEmoji} ${preview}`,
        `adm:r:${r.id}:${filterCode}:${safePage}`
      ),
    ]);
  }

  const codes = ['a', 'n', 'p', 'd', 'r'];
  for (let i = 0; i < codes.length; i += 2) {
    const row = [];
    for (let j = i; j < i + 2 && j < codes.length; j++) {
      const c = codes[j];
      const name = CODE2NAME[c];
      const label = c === filterCode ? `• ${FILTER_LABELS[name]} •` : FILTER_LABELS[name];
      row.push(Keyboard.button.callback(label, `adm:reports:${c}:0`));
    }
    buttons.push(row);
  }

  if (totalPages > 1) {
    const nav = [];
    if (safePage > 0) {
      nav.push(Keyboard.button.callback('◀️', `adm:reports:${filterCode}:${safePage - 1}`));
    }
    nav.push(Keyboard.button.callback(`${safePage + 1}/${totalPages}`, 'adm:noop'));
    if (safePage < totalPages - 1) {
      nav.push(Keyboard.button.callback('▶️', `adm:reports:${filterCode}:${safePage + 1}`));
    }
    buttons.push(nav);
  }

  buttons.push([Keyboard.button.callback('🏠 Админ-меню', 'adm:main')]);
  return Keyboard.inlineKeyboard(buttons);
}

function adminReportDetailKeyboard(report, filterCode, page) {
  const order = ['new', 'in_progress', 'done', 'rejected'];
  const buttons = [];
  for (let i = 0; i < order.length; i += 2) {
    const row = [];
    for (let j = i; j < i + 2 && j < order.length; j++) {
      const s = order[j];
      const label = report.status === s ? `• ${STATUS_LABELS[s]} •` : STATUS_LABELS[s];
      row.push(
        Keyboard.button.callback(
          label,
          `adm:rs:${report.id}:${NAME2CODE[s]}:${filterCode}:${page}`
        )
      );
    }
    buttons.push(row);
  }
  buttons.push([
    Keyboard.button.callback('💬 Комментарий', `adm:rc:${report.id}:${filterCode}:${page}`),
  ]);
  buttons.push([Keyboard.button.callback('◀️ К списку', `adm:reports:${filterCode}:${page}`)]);
  buttons.push([Keyboard.button.callback('🏠 Админ-меню', 'adm:main')]);
  return Keyboard.inlineKeyboard(buttons);
}

function formatReportDetail(report, users) {
  const user = users.find(u => u.user_id === report.userId);
  const name = user ? user.name || user.username || report.userId : report.userId;
  const lines = [
    `📋 Заявка #${report.id}\n`,
    `Тип: ${report.type === 'graffiti' ? '🚨 Наркограффити' : '🌐 Сайт'}`,
    `Статус: ${STATUS_LABELS[report.status] || report.status}\n`,
  ];
  if (report.type === 'graffiti') {
    lines.push(`📍 Адрес: ${report.address || '—'}`);
    lines.push(`🖼 Фото: ${(report.photos || []).length} шт.`);
  } else {
    lines.push(`🔗 Ссылка: ${report.link || '—'}`);
    lines.push(`📋 Причина: ${report.reasonText || '—'}`);
  }
  lines.push(`👤 Пользователь: ${name} (${report.userId})`);
  lines.push(`📅 ${new Date(report.createdAt).toLocaleString('ru-RU')}`);
  if (report.adminComment) lines.push(`\n💬 Комментарий: ${report.adminComment}`);
  return lines.join('\n');
}

function applyReportFilter(reports, filterCode) {
  const name = CODE2NAME[filterCode] || 'all';
  if (name === 'all') return reports;
  return reports.filter(r => r.status === name);
}

/** Карточка заявки: текст + фото-вложения + кнопки статусов */
async function sendReportCard(ctx, report, filterCode, page, prefix = '') {
  const users = await getAllUsers();
  const text = (prefix ? prefix + '\n\n' : '') + formatReportDetail(report, users);
  const imgs = report.type === 'graffiti' ? photoAttachments(report.photos || []) : [];
  const keyboard = adminReportDetailKeyboard(report, filterCode, page);
  // вложения: сначала фото, потом клавиатура
  const attachments = [...imgs, keyboard];
  // edit с картинками часто ломается — шлём новым сообщением
  await botReply(ctx, text, { attachments });
}

async function showAdminMain(ctx) {
  await botEdit(ctx, '🔐 Админ-панель\n\nВыберите раздел:', {
    attachments: [adminMainKeyboard()],
  });
}

async function showAdminReports(ctx, filterCode, page) {
  const all = await getAllReports();
  const filtered = applyReportFilter(all, filterCode).slice().reverse();
  const header = filtered.length
    ? `📋 Заявки · ${FILTER_LABELS[CODE2NAME[filterCode]] || 'Все'}\nНайдено: ${filtered.length}`
    : `📋 Заявки · ${FILTER_LABELS[CODE2NAME[filterCode]] || 'Все'}\nПока пусто.`;
  await botEdit(ctx, header, {
    attachments: [adminReportsKeyboard(filterCode, page, filtered)],
  });
}

async function showAdminReport(ctx, id, filterCode, page) {
  const reports = await getAllReports();
  const report = reports.find(r => r.id === Number(id));
  if (!report) {
    return await botEdit(ctx, 'Заявка не найдена.', { attachments: [adminMainKeyboard()] });
  }
  await sendReportCard(ctx, report, filterCode, page);
}

async function showAdminUsers(ctx, page) {
  const users = await getAllUsers();
  const PER_PAGE = 10;
  const total = users.length;
  const totalPages = Math.max(1, Math.ceil(total / PER_PAGE));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const slice = users
    .slice()
    .reverse()
    .slice(safePage * PER_PAGE, safePage * PER_PAGE + PER_PAGE);

  let text = `👥 Пользователи (${total})\n`;
  if (!total) text += '\nПока пусто.';
  else {
    text += `\nСтраница ${safePage + 1}/${totalPages}\n\n`;
    for (const u of slice) {
      text += `• ${u.name || u.username || '—'} · ${u.user_id}\n  первый: ${new Date(u.firstSeen).toLocaleString('ru-RU')}\n  последний: ${new Date(u.lastSeen).toLocaleString('ru-RU')}\n\n`;
    }
  }

  const buttons = [];
  if (totalPages > 1) {
    const nav = [];
    if (safePage > 0) nav.push(Keyboard.button.callback('◀️', `adm:users:${safePage - 1}`));
    nav.push(Keyboard.button.callback(`${safePage + 1}/${totalPages}`, 'adm:noop'));
    if (safePage < totalPages - 1) {
      nav.push(Keyboard.button.callback('▶️', `adm:users:${safePage + 1}`));
    }
    buttons.push(nav);
  }
  buttons.push([Keyboard.button.callback('🏠 Админ-меню', 'adm:main')]);
  await botEdit(ctx, text, { attachments: [Keyboard.inlineKeyboard(buttons)] });
}

async function showAdminStats(ctx) {
  const reports = await getAllReports();
  const users = await getAllUsers();
  const byStatus = reports.reduce((acc, r) => {
    acc[r.status] = (acc[r.status] || 0) + 1;
    return acc;
  }, {});
  const lines = [
    '📊 Статистика\n',
    `Всего заявок: ${reports.length}`,
    `🆕 Новые: ${byStatus.new || 0}`,
    `🔄 В работе: ${byStatus.in_progress || 0}`,
    `✅ Выполнено: ${byStatus.done || 0}`,
    `❌ Отклонено: ${byStatus.rejected || 0}\n`,
    `👥 Пользователей: ${users.length}`,
  ];
  await botEdit(ctx, lines.join('\n'), {
    attachments: [
      Keyboard.inlineKeyboard([[Keyboard.button.callback('🏠 Админ-меню', 'adm:main')]]),
    ],
  });
}

async function doBroadcast(ctx, text) {
  const users = await getAllUsers();
  await botReply(ctx, `Начинаю рассылку на ${users.length} пользователей...`);
  let success = 0;
  let fail = 0;
  for (const u of users) {
    try {
      await ctx.api.sendMessageToUser(
        u.user_id,
        `⚠️ **Важное предупреждение**\n\n${text}`,
        { format: 'markdown' }
      );
      success++;
      await new Promise(r => setTimeout(r, 45));
    } catch {
      fail++;
    }
  }
  await botReply(ctx, `Готово.\nУспешно: ${success}\nОшибок: ${fail}`, {
    attachments: [adminMainKeyboard()],
  });
}

bot.use(async (ctx, next) => {
  if (ctx.user) await saveUser(ctx.user);
  if (!isAdmin(ctx.user?.user_id)) return next();
  const text = ctx.message?.body?.text;
  if (!text || text.startsWith('/') || ctx.updateType === 'message_callback') return next();

  if (ctx.session?.adminPendingComment) {
    const { id, filter, page } = ctx.session.adminPendingComment;
    ctx.session.adminPendingComment = null;
    const reports = await getAllReports();
    const report = reports.find(r => r.id === Number(id));
    if (!report) {
      return await botReply(ctx, 'Заявка не найдена.', { attachments: [adminMainKeyboard()] });
    }
    const updated = await updateReportStatus(id, report.status, text);
    if (updated && ['in_progress', 'done', 'rejected'].includes(updated.status)) {
      await notifyUserAboutStatus(bot.api, updated.userId, updated);
    }
    await sendReportCard(ctx, updated, filter, page, '💬 Комментарий сохранён.');
    return;
  }

  if (ctx.session?.adminPendingBroadcast) {
    ctx.session.adminPendingBroadcast = null;
    await doBroadcast(ctx, text);
    return;
  }
  return next();
});

bot.use(scenarios.controllerMiddleware());

// ====================== КОМАНДЫ ======================
bot.command('start', async ctx => {
  cancelActiveScenario(ctx);
  ctx.session.graffiti = null;
  ctx.session.site = null;
  ctx.session.lastBotMid = null;
  await botReply(ctx, TEXTS.welcome, { attachments: [mainMenuKeyboard(ctx.user?.user_id)] });
});

bot.command('admin', async ctx => {
  if (!isAdmin(ctx.user?.user_id)) {
    return botReply(
      ctx,
      `Нет доступа.\nВаш id: ${ctx.user?.user_id}\nАдмины: ${ADMIN_IDS.join(', ') || '—'}`
    );
  }
  cancelActiveScenario(ctx);
  await showAdminMain(ctx);
});

bot.command('cancel', async ctx => {
  if (ctx.session) {
    ctx.session.adminPendingComment = null;
    ctx.session.adminPendingBroadcast = null;
    ctx.session.graffiti = null;
    ctx.session.site = null;
  }
  cancelActiveScenario(ctx);
  await botReply(ctx, 'Диалог отменён.', {
    attachments: [mainMenuKeyboard(ctx.user?.user_id)],
  });
});

bot.command('broadcast', async ctx => {
  if (!isAdmin(ctx.user?.user_id)) return botReply(ctx, 'Только для администраторов.');
  const text = ctx.message?.body?.text?.replace(/^\/broadcast\s*/i, '').trim();
  if (!text) return botReply(ctx, 'Использование:\n/broadcast Текст предупреждения');
  await doBroadcast(ctx, text);
});

bot.command('myid', async ctx => {
  await botReply(
    ctx,
    `Ваш user_id: ${ctx.user?.user_id}\nАдмины: ${ADMIN_IDS.join(', ') || '—'}`
  );
});

// ====================== ДЕЙСТВИЯ ======================
bot.action('cancel', async ctx => {
  await ctx.answerOnCallback({ notification: 'Отменено' });
  cancelActiveScenario(ctx);
  if (ctx.session) {
    ctx.session.graffiti = null;
    ctx.session.site = null;
  }
  await botReply(ctx, 'Диалог отменён.', {
    attachments: [mainMenuKeyboard(ctx.user?.user_id)],
  });
});

bot.action('menu:main', async ctx => {
  await ctx.answerOnCallback({ notification: '✓' });
  cancelActiveScenario(ctx);
  if (ctx.session) {
    ctx.session.graffiti = null;
    ctx.session.site = null;
  }
  await botEdit(ctx, TEXTS.welcome, {
    attachments: [mainMenuKeyboard(ctx.user?.user_id)],
  });
});

bot.action('menu:graffiti', async ctx => {
  await ctx.answerOnCallback({ notification: '✓' });
  cancelActiveScenario(ctx);
  ctx.session.graffiti = { address: null, photos: [] };
  await scenarios.start(graffitiScenario)(ctx);
});

bot.action('menu:site', async ctx => {
  await ctx.answerOnCallback({ notification: '✓' });
  cancelActiveScenario(ctx);
  ctx.session.site = { link: null };
  await scenarios.start(siteScenario)(ctx);
});

bot.action('menu:info', async ctx => {
  await ctx.answerOnCallback({ notification: '✓' });
  await botEdit(ctx, TEXTS.info, {
    attachments: [backToMenuKeyboard()],
    format: 'markdown',
  });
});

bot.action('menu:doctor', async ctx => {
  await ctx.answerOnCallback({ notification: '✓' });
  await botEdit(ctx, TEXTS.doctor, {
    attachments: [backToMenuKeyboard()],
    format: 'markdown',
  });
});

bot.action('menu:about', async ctx => {
  await ctx.answerOnCallback({ notification: '✓' });
  await botEdit(ctx, TEXTS.about, {
    attachments: [backToMenuKeyboard()],
    format: 'markdown',
  });
});

bot.action('photos:done', async ctx => {
  await ctx.answerOnCallback({ notification: 'Отправляем...' });
  logCtx('ACTION photos:done', ctx);

  const data = {
    ...(ctx.scenario?.data || {}),
    ...(ctx.session?.graffiti || {}),
  };

  if (!data.address) {
    return await botReply(ctx, 'Ошибка. Начните заново (нет адреса).', {
      attachments: [mainMenuKeyboard(ctx.user?.user_id)],
    });
  }
  const photos = data.photos || [];
  if (photos.length === 0) {
    return await botReply(ctx, 'Вы не прислали ни одного фото. Пришлите фото и нажмите «Готово».', {
      attachments: [donePhotosKeyboard()],
    });
  }

  const report = await saveReport({
    type: 'graffiti',
    address: data.address,
    photos,
    userId: ctx.user?.user_id,
  });
  await notifyAdmins(ctx, {
    type: 'graffiti',
    address: data.address,
    photosCount: photos.length,
    photos,
    userId: ctx.user?.user_id,
    id: report.id,
  });

  try {
    await ctx.scenario?.complete?.();
  } catch (e) {
    console.log('[SCENARIO] complete', e.message);
  }
  ctx.session.graffiti = null;

  await botReply(ctx, TEXTS.thankGraffiti(data.address, photos.length), {
    attachments: [mainMenuKeyboard(ctx.user?.user_id)],
  });
});

bot.action(/reason:(.+)/, async ctx => {
  const reasonId = ctx.match[1];
  const reason = REASONS.find(r => r.id === reasonId);
  if (!reason) {
    return await ctx.answerOnCallback({ notification: 'Неизвестная причина' });
  }
  await ctx.answerOnCallback({ notification: reason.text });

  const data = {
    ...(ctx.scenario?.data || {}),
    ...(ctx.session?.site || {}),
  };

  if (!data.link) {
    return await botReply(ctx, 'Ошибка сценария. Начните заново (нет ссылки).', {
      attachments: [mainMenuKeyboard(ctx.user?.user_id)],
    });
  }

  const report = await saveReport({
    type: 'site',
    link: data.link,
    reason: reasonId,
    reasonText: reason.text,
    userId: ctx.user?.user_id,
  });
  await notifyAdmins(ctx, {
    type: 'site',
    link: data.link,
    reason: reasonId,
    userId: ctx.user?.user_id,
    id: report.id,
  });

  try {
    await ctx.scenario?.complete?.();
  } catch (e) {
    console.log('[SCENARIO] complete', e.message);
  }
  ctx.session.site = null;

  await botReply(ctx, TEXTS.thankSite(data.link, reason.text), {
    attachments: [mainMenuKeyboard(ctx.user?.user_id)],
  });
});

// ====================== АДМИН ======================
bot.action(
  'adm:main',
  adminOnly(async ctx => {
    await ctx.answerOnCallback({ notification: '✓' });
    await showAdminMain(ctx);
  })
);

bot.action('adm:noop', async ctx => {
  await ctx.answerOnCallback({ notification: '✓' });
});

bot.action(
  'adm:usermode',
  adminOnly(async ctx => {
    await ctx.answerOnCallback({ notification: 'Обычное меню' });
    await botEdit(ctx, TEXTS.welcome, {
      attachments: [mainMenuKeyboard(ctx.user?.user_id)],
    });
  })
);

bot.action(
  'adm:stats',
  adminOnly(async ctx => {
    await ctx.answerOnCallback({ notification: '✓' });
    await showAdminStats(ctx);
  })
);

bot.action(
  /adm:reports:([a-z]):(\d+)/,
  adminOnly(async ctx => {
    await ctx.answerOnCallback({ notification: '✓' });
    await showAdminReports(ctx, ctx.match[1], Number(ctx.match[2]));
  })
);

bot.action(
  /adm:users:(\d+)/,
  adminOnly(async ctx => {
    await ctx.answerOnCallback({ notification: '✓' });
    await showAdminUsers(ctx, Number(ctx.match[1]));
  })
);

bot.action(
  /adm:r:(\d+):([a-z]):(\d+)/,
  adminOnly(async ctx => {
    await ctx.answerOnCallback({ notification: '✓' });
    await showAdminReport(ctx, Number(ctx.match[1]), ctx.match[2], Number(ctx.match[3]));
  })
);

bot.action(
  /adm:rs:(\d+):([a-z]):([a-z]):(\d+)/,
  adminOnly(async ctx => {
    const id = Number(ctx.match[1]);
    const shortStatus = ctx.match[2];
    const filterCode = ctx.match[3];
    const page = Number(ctx.match[4]);
    const status = CODE2NAME[shortStatus] === 'all' ? 'new' : CODE2NAME[shortStatus];

    const reports = await getAllReports();
    const report = reports.find(r => r.id === id);
    if (!report) return await ctx.answerOnCallback({ notification: 'Заявка не найдена' });

    const updated = await updateReportStatus(id, status, report.adminComment);
    if (updated && ['in_progress', 'done', 'rejected'].includes(updated.status)) {
      await notifyUserAboutStatus(bot.api, updated.userId, updated);
    }

    await ctx.answerOnCallback({ notification: `Статус: ${STATUS_LABELS[status]}` });
    await sendReportCard(ctx, updated, filterCode, page);
  })
);

bot.action(
  /adm:rc:(\d+):([a-z]):(\d+)/,
  adminOnly(async ctx => {
    const id = Number(ctx.match[1]);
    const filterCode = ctx.match[2];
    const page = Number(ctx.match[3]);

    const reports = await getAllReports();
    const report = reports.find(r => r.id === id);
    if (!report) return await ctx.answerOnCallback({ notification: 'Заявка не найдена' });

    ctx.session.adminPendingComment = { id, filter: filterCode, page };
    await ctx.answerOnCallback({ notification: 'Пришлите комментарий' });
    await botReply(
      ctx,
      `💬 Комментарий к заявке #${id}\n\nПришлите текст (или /cancel).\nТекущий: ${report.adminComment || '—'}`,
      {
        attachments: [
          Keyboard.inlineKeyboard([[Keyboard.button.callback('❌ Отменить', 'adm:cancelcomment')]]),
        ],
      }
    );
  })
);

bot.action(
  'adm:cancelcomment',
  adminOnly(async ctx => {
    ctx.session.adminPendingComment = null;
    await ctx.answerOnCallback({ notification: 'Отменено' });
    await showAdminMain(ctx);
  })
);

bot.action(
  'adm:broadcast',
  adminOnly(async ctx => {
    await ctx.answerOnCallback({ notification: '✓' });
    ctx.session.adminPendingBroadcast = true;
    await botReply(ctx, '📢 Рассылка\n\nПришлите текст сообщения (или /cancel).', {
      attachments: [
        Keyboard.inlineKeyboard([[Keyboard.button.callback('❌ Отменить', 'adm:cancelbroadcast')]]),
      ],
    });
  })
);

bot.action(
  'adm:cancelbroadcast',
  adminOnly(async ctx => {
    ctx.session.adminPendingBroadcast = null;
    await ctx.answerOnCallback({ notification: 'Отменено' });
    await showAdminMain(ctx);
  })
);

bot.use(scenarios.interceptMiddleware());

bot
  .start({
    mode: 'webhook',
    options: {
      domain: WEBHOOK_DOMAIN,
      port: PORT,
      path: '/webhook/graffiti',
      secret: WEBHOOK_SECRET,
    },
  })
  .then(() => {
    console.log(
      `✅ Бот "СтопГраффити" запущен (порт ${PORT}, URL: ${WEBHOOK_DOMAIN}/webhook/graffiti)`
    );
  })
  .catch(err => {
    console.error('❌ Ошибка запуска:', err);
  });
