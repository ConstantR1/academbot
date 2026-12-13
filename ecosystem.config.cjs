module.exports = {
  apps: [
    {
      name: 'max-bot',
      script: 'src/start-bot.js',
      watch: false,
      env: {
        NODE_ENV: 'production',
        NODE_EXTRA_CA_CERTS: '/var/www/sleepy_cat/data/ca-certs/russian-trusted-ca-bundle.pem',
      },
      env_file: '.env',
    },
    {
      name: 'max-web',
      script: 'web/server.js',
      watch: false,
      env: {
        NODE_ENV: 'production',
        PORT: 3000,
        NODE_EXTRA_CA_CERTS: '/var/www/sleepy_cat/data/ca-certs/russian-trusted-ca-bundle.pem',
      },
      env_file: '.env',
    },
    {
      name: 'max-graffiti-bot',
      script: 'src/graffiti-bot.js',
      watch: false,
      env: {
        NODE_ENV: 'production',
        NODE_EXTRA_CA_CERTS: '/var/www/sleepy_cat/data/ca-certs/russian-trusted-ca-bundle.pem',
      },
      env_file: '.env',
    },
  ],
};