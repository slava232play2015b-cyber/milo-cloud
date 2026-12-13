'use strict';

const path = require('path');
const fs = require('fs');
const MiloServer = require('./server');

const port = Number(process.argv[2] || process.env.PORT || 3311);
const host = process.env.HOST || '0.0.0.0';
const dataDir = process.env.DATA_DIR || path.join(__dirname, 'server-data');

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Укажите корректный порт');
  process.exit(1);
}

fs.mkdirSync(dataDir, { recursive: true });

const server = new MiloServer({ dataDir, port, host });

server.httpServer.once('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `Порт ${port} занят` : 'Ошибка сервера: ' + err.message);
  process.exit(1);
});

(async () => {
  try {
    await server.init();
    if (server.db) console.log('База данных подключена');
  } catch (e) {
    console.error('База недоступна, работаю с файлом:', e.message);
  }

  server.start();

  setTimeout(() => {
    const addresses = server.lanAddresses();
    console.log('');
    console.log('Milo server запущен');
    console.log(`  Порт:     ${port}`);
    console.log(`  Локально: http://127.0.0.1:${port}`);
    for (const ip of addresses) console.log(`  В сети:   http://${ip}:${port}`);
    if (process.env.RENDER_EXTERNAL_URL) console.log(`  Публично: ${process.env.RENDER_EXTERNAL_URL}`);
    console.log(`  Данные:   ${server.db ? 'PostgreSQL' : dataDir}`);
    console.log('');
    console.log('Остановка: Ctrl+C');
  }, 300);
})();

process.on('SIGINT', () => {
  console.log('\nОстановка сервера…');
  server.httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500);
});
