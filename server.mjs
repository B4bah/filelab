import { mkdirSync } from 'node:fs';
import { config } from './src/config.mjs';
import { openDb } from './src/db.mjs';
import { createApp } from './src/api.mjs';
import { log } from './src/log.mjs';

mkdirSync(config.tmpDir, { recursive: true });
mkdirSync(`${config.dataDir}/jobs`, { recursive: true });

const db = openDb(config.dbFile);
const app = createApp(db);

const server = app.listen(config.port, config.host, () => {
  log('api.listening', { host: config.host, port: server.address().port, version: config.version, pid: process.pid });
});

// Остановка API не трогает обработчик: у них разные процессы и разные службы
function shutdown(signal) {
  log('api.stopping', { signal });
  server.close(() => {
    db.close();
    process.exit(0);
  });
  server.closeAllConnections();
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
