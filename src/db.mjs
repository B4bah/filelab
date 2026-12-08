import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  seq           INTEGER PRIMARY KEY AUTOINCREMENT,
  id            TEXT NOT NULL UNIQUE,
  state         TEXT NOT NULL CHECK (state IN ('queued','running','succeeded','failed')),
  params_json   TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  started_at    TEXT,
  finished_at   TEXT,
  error_code    TEXT,
  error_message TEXT,
  child_pid     INTEGER,
  summary_json  TEXT
);
CREATE INDEX IF NOT EXISTS jobs_state_order ON jobs (state, created_at, seq);

CREATE TABLE IF NOT EXISTS job_files (
  job_id        TEXT NOT NULL REFERENCES jobs(id),
  idx           INTEGER NOT NULL,
  original_name TEXT NOT NULL,
  stored_name   TEXT NOT NULL,
  size          INTEGER NOT NULL,
  PRIMARY KEY (job_id, idx)
);

CREATE TABLE IF NOT EXISTS job_results (
  job_id TEXT NOT NULL REFERENCES jobs(id),
  name   TEXT NOT NULL,
  size   INTEGER NOT NULL,
  PRIMARY KEY (job_id, name)
);
`;

export function openDb(file) {
  mkdirSync(dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // busy_timeout первым: API и обработчик открывают одну БД, писатель в SQLite один,
  // остальные ждут (до 5 с), а не падают сразу с SQLITE_BUSY
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(SCHEMA);

  const q = {
    insertJob: db.prepare(`INSERT INTO jobs (id, state, params_json, created_at) VALUES (?, 'queued', ?, ?)`),
    insertFile: db.prepare(`INSERT INTO job_files (job_id, idx, original_name, stored_name, size) VALUES (?, ?, ?, ?, ?)`),
    nextQueued: db.prepare(`SELECT id, params_json, created_at FROM jobs WHERE state = 'queued' ORDER BY created_at, seq LIMIT 1`),
    markRunning: db.prepare(`UPDATE jobs SET state = 'running', started_at = ? WHERE id = ? AND state = 'queued'`),
    setPid: db.prepare(`UPDATE jobs SET child_pid = ? WHERE id = ? AND state = 'running'`),
    markSucceeded: db.prepare(`UPDATE jobs SET state = 'succeeded', finished_at = ?, summary_json = ? WHERE id = ? AND state = 'running'`),
    markFailed: db.prepare(`UPDATE jobs SET state = 'failed', finished_at = ?, error_code = ?, error_message = ? WHERE id = ? AND state = 'running'`),
    insertResult: db.prepare(`INSERT INTO job_results (job_id, name, size) VALUES (?, ?, ?)`),
    running: db.prepare(`SELECT id, child_pid FROM jobs WHERE state = 'running' ORDER BY seq`),
    job: db.prepare(`SELECT * FROM jobs WHERE id = ?`),
    recent: db.prepare(`SELECT * FROM jobs ORDER BY seq DESC LIMIT ?`),
    files: db.prepare(`SELECT original_name, stored_name, size FROM job_files WHERE job_id = ? ORDER BY idx`),
    results: db.prepare(`SELECT name, size FROM job_results WHERE job_id = ? ORDER BY name`),
    ping: db.prepare(`SELECT 1 AS ok`),
  };

  // Короткая транзакция. IMMEDIATE берёт блокировку записи сразу, поэтому выдача задания
  // «прочитать queued → пометить running» не может чередоваться с другим писателем.
  function tx(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch { /* уже откатилось */ }
      throw e;
    }
  }

  const hydrate = (row) => (row ? { row, files: q.files.all(row.id), results: q.results.all(row.id) } : null);

  return {
    ping: () => q.ping.get().ok === 1,

    createJob({ id, paramsJson, files, now }) {
      tx(() => {
        q.insertJob.run(id, paramsJson, now);
        files.forEach((f, i) => q.insertFile.run(id, i, f.originalName, f.storedName, f.size));
      });
    },

    // Выдача задания: одна короткая транзакция. Транзакцию на время обработки НЕ держим.
    claimNextJob(now) {
      return tx(() => {
        const row = q.nextQueued.get();
        if (!row) return null;
        const r = q.markRunning.run(now, row.id);
        return r.changes === 1 ? row : null;
      });
    },

    inputFile: (id) => q.files.all(id)[0] ?? null,
    setChildPid: (id, pid) => q.setPid.run(pid, id),

    // Условие state = 'running' в UPDATE делает завершение идемпотентным: второй вызов ничего не изменит
    finishSucceeded(id, results, summary, now) {
      return tx(() => {
        if (q.markSucceeded.run(now, JSON.stringify(summary), id).changes !== 1) return false;
        for (const r of results) q.insertResult.run(id, r.name, r.size);
        return true;
      });
    },
    finishFailed: (id, code, message, now) => q.markFailed.run(now, code, message, id).changes === 1,

    listRunning: () => q.running.all(),
    getJob: (id) => hydrate(q.job.get(id)),
    listJobs: (limit) => q.recent.all(limit).map(hydrate),
    close: () => db.close(),
  };
}
