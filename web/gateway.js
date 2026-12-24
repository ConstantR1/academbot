/**
 * gateway.js — тонкий вход для ISP (unix socket).
 * Очередь и миниапп — РАЗНЫЕ процессы на localhost.
 *
 * pm2:
 *   gateway  → этот файл (сокет)
 *   queue    → server.js SERVICE_MODE=queue   PORT=3010
 *   miniapp  → server.js SERVICE_MODE=miniapp PORT=3011
 *
 * Рестарт только miniapp → очередь жива.
 */
import http from 'http';
import fs from 'fs';
import { URL } from 'url';

const SOCKET = process.env.NODE_SOCKET || '/var/www/sleepy_cat/data/nodejs/1.sock';
const QUEUE_HOST = process.env.QUEUE_HOST || '127.0.0.1';
const QUEUE_PORT = parseInt(process.env.QUEUE_PORT || '3010', 10);
const MINI_HOST = process.env.MINIAPP_HOST || '127.0.0.1';
const MINI_PORT = parseInt(process.env.MINIAPP_PORT || '3011', 10);
const SANDBOX_HOST = process.env.SANDBOX_HOST || '127.0.0.1';
const SANDBOX_PORT = parseInt(process.env.SANDBOX_PORT || '3012', 10);

/** Пути, которые обслуживает сервис очереди/деканата */
function isQueuePath(urlPath) {
  const p = urlPath.split('?')[0];
  const rules = [
    /^\/api\/queue(\/|$)/,
    /^\/api\/queue-all$/,
    /^\/api\/queue-config/,
    /^\/api\/appointment$/,
    /^\/api\/available-slots/,
    /^\/api\/today-appointments/,
    /^\/api\/window\//,
    /^\/api\/display-config/,
    /^\/api\/dean\//,
    /^\/api\/documents\//,
    /^\/api\/get-next-id$/,
    /^\/api\/faculties$/,
    /^\/api\/courses$/,
    /^\/api\/internal\/notify$/,
    /^\/webhook\//,
    // статика экранов очереди, если есть
    /^\/queue/,
    /^\/dean/,
    /^\/display/,
  ];
  return rules.some((re) => re.test(p));
}

function isSandboxPath(urlPath) {
  const p = urlPath.split('?')[0];
  return /^\/lab(\/|$)/.test(p);
}

function targetFor(req) {
  const u = req.url || '/';
  if (isSandboxPath(u)) return { host: SANDBOX_HOST, port: SANDBOX_PORT, name: 'sandbox' };
  if (isQueuePath(u)) return { host: QUEUE_HOST, port: QUEUE_PORT, name: 'queue' };
  return { host: MINI_HOST, port: MINI_PORT, name: 'miniapp' };
}

function proxy(req, res) {
  const t = targetFor(req);
  const headers = { ...req.headers, host: `${t.host}:${t.port}`, 'x-forwarded-by': 'gateway' };

  const opts = {
    hostname: t.host,
    port: t.port,
    path: req.url,
    method: req.method,
    headers,
  };

  const preq = http.request(opts, (pres) => {
    // SSE / long-poll: не буферизуем
    res.writeHead(pres.statusCode || 502, pres.headers);
    pres.pipe(res);
  });

  preq.on('error', (err) => {
    console.error(`[gateway] ${t.name} ${opts.method} ${opts.path}:`, err.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        error: 'bad_gateway',
        service: t.name,
        message: `Сервис «${t.name}» недоступен (${err.message}). Проверь pm2.`,
      }));
    } else {
      res.end();
    }
  });

  req.pipe(preq);
}

const server = http.createServer((req, res) => {
  // health
  if ((req.url || '').split('?')[0] === '/gateway-health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      queue: `${QUEUE_HOST}:${QUEUE_PORT}`,
      miniapp: `${MINI_HOST}:${MINI_PORT}`,
    }));
    return;
  }
  proxy(req, res);
});

// --- listen unix socket (ISP) ---
try {
  if (fs.existsSync(SOCKET)) {
    try { fs.unlinkSync(SOCKET); } catch (_) {}
  }
} catch (_) {}

const oldUmask = process.umask(0o000);
server.listen(SOCKET, () => {
  process.umask(oldUmask);
  try { fs.chmodSync(SOCKET, 0o775); } catch (_) {}
  console.log(`[gateway] listening on ${SOCKET}`);
  console.log(`[gateway] queue  → ${QUEUE_HOST}:${QUEUE_PORT}`);
  console.log(`[gateway] miniapp→ ${MINI_HOST}:${MINI_PORT}`);
});

// optional local debug port
const DBG = process.env.GATEWAY_DEBUG_PORT;
if (DBG) {
  http.createServer((req, res) => proxy(req, res)).listen(parseInt(DBG, 10), '127.0.0.1', () => {
    console.log(`[gateway] debug http://127.0.0.1:${DBG}`);
  });
}
