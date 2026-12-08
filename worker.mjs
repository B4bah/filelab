import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, jobDirs, RESULT_NAMES } from './src/config.mjs';
import { openDb } from './src/db.mjs';
import { log } from './src/log.mjs';

const PROCESSOR = fileURLToPath(new URL('./processor/run.mjs', import.meta.url));
const OUTPUT_LIMIT = 64 * 1024;

mkdirSync(`${config.dataDir}/jobs`, { recursive: true });
const db = openDb(config.dbFile);

const running = new Map(); // id -> { child, startedAt, timer, timedOut, interrupted, finished, stdout, stderr }
let stopping = false;
let pollTimer = null;

const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- завершение задания ----------

function cleanTmp(outDir) {
  // Убираем только недописанные *.tmp-<pid> в каталоге ЭТОГО задания
  try {
    for (const name of readdirSync(outDir)) if (/\.tmp-\d+$/.test(name)) rmSync(join(outDir, name), { force: true });
  } catch { /* каталога может не быть */ }
}

function fail(jobId, code, message, extra = {}) {
  cleanTmp(jobDirs(jobId).out);
  try {
    if (db.finishFailed(jobId, code, message, nowIso())) log('job.failed', { jobId, code, message, ...extra });
  } catch (e) {
    log('worker.db_error', { jobId, message: String(e.message) });
  }
}

function finish(jobId, entry, code, signal) {
  if (entry.finished) return;
  entry.finished = true;
  clearTimeout(entry.timer);
  running.delete(jobId);

  const extra = { pid: entry.child.pid, runMs: Date.now() - entry.startedAt };

  if (entry.interrupted) {
    fail(jobId, 'interrupted', 'Обработчик был остановлен во время выполнения задания', extra);
  } else if (entry.timedOut) {
    fail(jobId, 'timeout', `Превышено время обработки (${Math.round(config.jobTimeoutMs / 1000)} с)`, extra);
  } else if (code === 0) {
    const dirs = jobDirs(jobId);
    const results = [];
    for (const name of RESULT_NAMES) {
      try {
        const st = statSync(join(dirs.out, name));
        if (!st.isFile()) throw new Error('not a file');
        results.push({ name, size: st.size });
      } catch {
        return fail(jobId, 'internal_error', `Обработчик завершился без файла ${name}`, extra);
      }
    }
    let summary = null;
    try { summary = JSON.parse(entry.stdout.trim().split('\n').pop()); } catch { /* summary необязателен */ }
    try {
      // Успех объявляем только после того, как файлы проверены на диске
      if (db.finishSucceeded(jobId, results, summary, nowIso())) {
        log('job.succeeded', { jobId, ...extra, results: results.map((r) => r.name) });
      }
    } catch (e) {
      log('worker.db_error', { jobId, message: String(e.message) });
    }
  } else if (code === 2) {
    // Код 2 — «плохой вход»: причину процессор пишет JSON-ом в stderr
    let err = {};
    try { err = JSON.parse(entry.stderr.trim().split('\n').pop()); } catch { /* ниже запасной вариант */ }
    const errCode = /^[a-z_]{1,40}$/.test(err.code ?? '') ? err.code : 'processing_error';
    fail(jobId, errCode, String(err.message ?? 'Не удалось обработать файл').slice(0, 300), extra);
  } else {
    log('job.child_crashed', { jobId, ...extra, exitCode: code, signal, stderr: entry.stderr.slice(-500) });
    fail(jobId, 'internal_error', 'Внутренняя ошибка обработчика', { ...extra, exitCode: code, signal });
  }
  tick();
}

// ---------- запуск задания ----------

function startJob(job) {
  const dirs = jobDirs(job.id);
  let child;
  try {
    const file = db.inputFile(job.id);
    const params = JSON.parse(job.params_json);
    // Аргументы отдельным массивом, без shell: ввод пользователя в командную строку не попадает.
    // Окружение дочернего процесса минимальное: ничего лишнего из окружения службы не передаём.
    child = spawn(
      process.execPath,
      [PROCESSOR, join(dirs.in, file.stored_name), String(params.windowFrames), dirs.out],
      { cwd: dirs.root, shell: false, stdio: ['ignore', 'pipe', 'pipe'], env: { TEST_DELAY_MS: String(config.testDelayMs) } },
    );
  } catch (e) {
    return fail(job.id, 'internal_error', 'Не удалось запустить обработку', { reason: String(e.message) });
  }

  const entry = {
    child, startedAt: Date.now(), timer: null,
    timedOut: false, interrupted: false, finished: false, stdout: '', stderr: '',
  };
  running.set(job.id, entry);

  child.stdout.on('data', (d) => { if (entry.stdout.length < OUTPUT_LIMIT) entry.stdout += d; });
  child.stderr.on('data', (d) => { if (entry.stderr.length < OUTPUT_LIMIT) entry.stderr += d; });
  child.on('error', (e) => {
    log('job.spawn_error', { jobId: job.id, message: String(e.message) });
    finish(job.id, entry, -1, null);
  });
  child.on('close', (code, signal) => finish(job.id, entry, code, signal));

  entry.timer = setTimeout(() => {
    entry.timedOut = true;
    child.kill('SIGKILL');
  }, config.jobTimeoutMs);

  if (child.pid) db.setChildPid(job.id, child.pid);
  log('job.started', {
    jobId: job.id,
    pid: child.pid,
    queueWaitMs: Date.now() - Date.parse(job.created_at),
    ...(config.testDelayMs ? { testDelayMs: config.testDelayMs } : {}),
  });
}

// ---------- очередь ----------

function tick() {
  if (stopping) return;
  try {
    // Лимит параллелизма считаем по своим дочерним процессам
    while (running.size < config.maxConcurrency) {
      const job = db.claimNextJob(nowIso());
      if (!job) break;
      startJob(job);
    }
  } catch (e) {
    log('worker.tick_error', { message: String(e.message) });
  }
}

// ---------- восстановление после аварии ----------

function isOurChild(pid, jobId) {
  try {
    // В командной строке нашего процессора есть путь к каталогу задания, значит в нём есть и jobId
    return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').some((arg) => arg.includes(jobId));
  } catch {
    return false; // процесса нет (или это не Linux)
  }
}

async function recover() {
  const stale = db.listRunning();
  for (const { id, child_pid: pid } of stale) {
    // Прежде чем объявить задание прерванным, убеждаемся, что его процесс действительно закончился
    if (pid && isOurChild(pid, id)) {
      log('recovery.kill_orphan', { jobId: id, pid });
      try { process.kill(pid, 'SIGKILL'); } catch { /* уже ушёл */ }
      for (let i = 0; i < 50 && isOurChild(pid, id); i++) await sleep(100);
      if (isOurChild(pid, id)) {
        log('recovery.child_alive', { jobId: id, pid });
        process.exit(1); // не можем гарантировать конец процесса: пусть systemd перезапустит и попробует снова
      }
    }
    fail(id, 'interrupted', 'Обработчик был остановлен во время выполнения задания', { reason: 'recovery', pid });
  }
  log('worker.recovered', { interrupted: stale.length });
}

// ---------- остановка ----------

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  clearInterval(pollTimer);
  log('worker.stopping', { signal, running: running.size });

  const graceEnd = Date.now() + config.shutdownGraceMs;
  while (running.size && Date.now() < graceEnd) await sleep(50);

  for (const entry of running.values()) {
    entry.interrupted = true;
    entry.child.kill('SIGKILL');
  }
  const killEnd = Date.now() + 3000;
  while (running.size && Date.now() < killEnd) await sleep(50);

  log('worker.stopped');
  db.close();
  process.exit(0);
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
for (const evt of ['uncaughtException', 'unhandledRejection']) {
  process.on(evt, (e) => {
    log('worker.fatal', { kind: evt, message: String(e?.message ?? e) });
    process.exit(1); // systemd перезапустит, а незавершённые задания закроет recover()
  });
}

await recover();
log('worker.started', {
  pid: process.pid,
  version: config.version,
  maxConcurrency: config.maxConcurrency,
  jobTimeoutMs: config.jobTimeoutMs,
});
tick();
pollTimer = setInterval(tick, config.pollMs);
