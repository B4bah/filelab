// Журнал: одна JSON-строка на событие в stdout, дальше его собирает journald.
// Содержимое загруженных файлов, пароли и ключи сюда не попадают.
export function log(event, fields = {}) {
  process.stdout.write(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) + '\n');
}
