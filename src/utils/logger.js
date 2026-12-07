// src/logger.js
// Улучшенный модуль логирования с поддержкой отладки регистрации

const ENABLED = process.env.DEBUG_BOT === 'true';
const AUTH_DEBUG = process.env.DEBUG_AUTH === 'true'; // отдельный флаг для авторизации

const COLORS = {
  info: '\x1b[36m',   // cyan
  warn: '\x1b[33m',   // yellow
  error: '\x1b[31m',  // red
  debug: '\x1b[35m',  // magenta
  auth: '\x1b[32m',   // green – для регистрации
  reset: '\x1b[0m',
  dim: '\x1b[2m'
};

function timestamp() {
  return new Date().toISOString();
}

function formatMessage(level, tag, message) {
  const color = COLORS[level] || '';
  const prefix = `${COLORS.dim}[${timestamp()}]${COLORS.reset} ${color}[${level.toUpperCase()}]${COLORS.reset} [${tag}]`;
  return `${prefix} ${message}`;
}

export const logger = {
  enabled: ENABLED,

  info(tag, message, ...args) {
    if (!this.enabled) return;
    console.log(formatMessage('info', tag, message), ...args);
  },

  warn(tag, message, ...args) {
    if (!this.enabled) return;
    console.warn(formatMessage('warn', tag, message), ...args);
  },

  error(tag, message, ...args) {
    // Ошибки выводим всегда, независимо от флага
    console.error(formatMessage('error', tag, message), ...args);
  },

  debug(tag, message, ...args) {
    if (!this.enabled) return;
    console.log(formatMessage('debug', tag, message), ...args);
  },

  // Специальный метод для логирования шагов регистрации/авторизации.
  // Выводит данные, только если включён общий флаг ENABLED или AUTH_DEBUG.
  auth(step, data = {}) {
    if (!this.enabled && !AUTH_DEBUG) return;
    const message = typeof data === 'string' ? data : JSON.stringify(data);
    console.log(formatMessage('auth', 'AUTH', `${step}: ${message}`));
  },

  // Включает или выключает общее логирование на лету
  setEnabled(enabled) {
    this.enabled = enabled;
  }
};