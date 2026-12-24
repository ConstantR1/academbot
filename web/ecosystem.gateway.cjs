# ecosystem.gateway.cjs — пример для pm2
# Скопируй в каталог проекта и поправь cwd под свой путь.

module.exports = {
  apps: [
    {
      name: 'gateway',
      cwd: '/var/www/sleepy_cat/data/www/max.kgsxa.ru', // поправь путь
      script: 'gateway.js',
      env: {
        NODE_SOCKET: '/var/www/sleepy_cat/data/nodejs/1.sock',
        QUEUE_PORT: '3010',
        MINIAPP_PORT: '3011',
      },
    },
    {
      name: 'queue',
      cwd: '/var/www/sleepy_cat/data/www/max.kgsxa.ru',
      script: 'server.js',
      env: {
        SERVICE_MODE: 'queue',
        PORT: '3010',
        // те же секреты, что в .env
      },
    },
    {
      name: 'miniapp',
      cwd: '/var/www/sleepy_cat/data/www/max.kgsxa.ru',
      script: 'server.js',
      env: {
        SERVICE_MODE: 'miniapp',
        PORT: '3011',
      },
    },
  ],
};
