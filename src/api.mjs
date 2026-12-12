import express from 'express';
import multer from 'multer';
import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { config, jobDirs, LIMITS } from './config.mjs';
import { log } from './log.mjs';

const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// Параметры темы 13. Неизвестные ключи игнорируем, в БД кладём только проверенное.
function parseParams(raw) {
  if (typeof raw !== 'string') throw new HttpError(400, 'invalid_params', 'Поле params обязательно (строка JSON)');
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'invalid_params', 'Поле params — некорректный JSON');
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new HttpError(400, 'invalid_params', 'params должен быть JSON-объектом');
  }
  const w = obj.windowFrames;
  if (typeof w !== 'number' || !Number.isSafeInteger(w) || w < 1) {
    throw new HttpError(400, 'invalid_params', 'windowFrames должен быть положительным целым числом');
  }
  return { windowFrames: w };
}

// busboy отдаёт имя файла в latin1; браузер присылает UTF-8, поэтому перекодируем обратно.
// Имя — только подпись для пользователя, на пути в файловой системе оно не влияет.
function displayName(raw) {
  let name = String(raw ?? '');
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  if (!decoded.includes('\uFFFD')) name = decoded;
  name = name.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200);
  return name || 'input.wav';
}

// Ошибка отдаётся в двух видах сразу: вложенный error (так в api-examples.json) и плоские code/message
// (так читает клиент). Оба описывают одно и то же.
function sendError(res, status, code, message) {
  res.status(status).json({ code, message, error: { code, message } });
}

function toApiJob({ row, files, results }) {
  return {
    id: row.id,
    state: row.state,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    error: row.state === 'failed' ? { code: row.error_code, message: row.error_message } : null,
    results:
      row.state === 'succeeded'
        ? results.map((r) => ({ name: r.name, size: r.size, url: `/api/jobs/${row.id}/results/${encodeURIComponent(r.name)}` }))
        : [],
    params: JSON.parse(row.params_json),
    files: files.map((f) => ({ name: f.original_name, size: f.size })),
    summary: row.summary_json ? JSON.parse(row.summary_json) : null,
  };
}

export function createApp(db) {
  const app = express();
  app.disable('x-powered-by');

  // Файлы сначала падают во временный каталог с именем, которое придумали мы
  const upload = multer({
    storage: multer.diskStorage({
      destination: config.tmpDir,
      filename: (req, file, cb) => cb(null, randomUUID()),
    }),
    limits: { fileSize: LIMITS.maxFileBytes, files: LIMITS.maxFiles, fields: 10, fieldSize: 64 * 1024, parts: 30 },
  }).array('files', LIMITS.maxFiles);

  function receiveUpload(req, res, next) {
    upload(req, res, (err) => {
      if (!err) return next();
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          return next(new HttpError(413, 'too_large', 'Файл больше 10 MiB'));
        }
        return next(new HttpError(400, 'bad_request', `Некорректная загрузка: ${err.code}`));
      }
      return next(new HttpError(400, 'bad_request', 'Не удалось разобрать форму загрузки'));
    });
  }

  app.get('/api/health', (req, res) => {
    let dbOk = false;
    try {
      dbOk = db.ping();
    } catch { /* ниже ответим 503 */ }
    res.status(dbOk ? 200 : 503).json({ status: dbOk ? 'ok' : 'error', version: config.version, topic: config.topic });
  });

  app.post('/api/jobs', receiveUpload, (req, res) => {
    const files = req.files ?? [];
    let jobRoot = null;
    try {
      const total = files.reduce((sum, f) => sum + f.size, 0);
      if (total > LIMITS.maxTotalBytes) throw new HttpError(413, 'too_large', 'Суммарный размер файлов больше 50 MiB');
      if (files.length !== 1) throw new HttpError(400, 'bad_files', 'Для темы 13 нужен ровно один WAV-файл в поле files');
      const params = parseParams(req.body?.params);

      const id = randomUUID();
      const dirs = jobDirs(id);
      jobRoot = dirs.root;
      mkdirSync(dirs.in, { recursive: true });
      mkdirSync(dirs.out, { recursive: true });
      const storedName = 'input.wav';
      renameSync(files[0].path, join(dirs.in, storedName));
      files[0].path = null; // уже перенесён, чистить во временном каталоге нечего

      // Строка в БД появляется ПОСЛЕ того, как файл лёг на место: обработчик не увидит задание без входа
      db.createJob({
        id,
        paramsJson: JSON.stringify(params),
        files: [{ originalName: displayName(files[0].originalname), storedName, size: files[0].size }],
        now: new Date().toISOString(),
      });
      log('job.accepted', { jobId: id, bytes: files[0].size, windowFrames: params.windowFrames });
      res.status(202).json({ id, state: 'queued' });
    } catch (e) {
      for (const f of files) if (f.path) rmSync(f.path, { force: true });
      if (jobRoot) rmSync(jobRoot, { recursive: true, force: true });
      throw e;
    }
  });

  app.get('/api/jobs', (req, res) => {
    res.json({ jobs: db.listJobs(100).map(toApiJob) });
  });

  app.get('/api/jobs/:id', (req, res) => {
    const job = ID_RE.test(req.params.id) ? db.getJob(req.params.id) : null;
    if (!job) throw new HttpError(404, 'not_found', 'Задание не найдено');
    res.json(toApiJob(job));
  });

  app.get('/api/jobs/:id/results/:name', (req, res) => {
    const job = ID_RE.test(req.params.id) ? db.getJob(req.params.id) : null;
    if (!job) throw new HttpError(404, 'not_found', 'Задание не найдено');
    // Отдаём только то, что записано в БД как результат этого задания, а не путь из URL
    const result = job.row.state === 'succeeded' ? job.results.find((r) => r.name === req.params.name) : null;
    if (!result) {
      const why = job.row.state === 'succeeded' ? 'У задания нет такого результата' : 'Результаты ещё не готовы';
      throw new HttpError(404, 'result_not_found', why);
    }
    res.sendFile(
      join(jobDirs(job.row.id).out, result.name),
      {
        dotfiles: 'deny',
        headers: {
          'X-Content-Type-Options': 'nosniff',
          // Если SVG откроют напрямую, а не через <img>, скрипты в нём всё равно не выполнятся
          'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        },
      },
      (err) => {
        if (err && !res.headersSent) sendError(res, 404, 'result_missing', 'Файл результата не найден на диске');
      },
    );
  });

  if (config.staticDir) app.use(express.static(config.staticDir));

  app.use((req, res) => sendError(res, 404, 'not_found', 'Нет такого адреса'));

  // Четыре аргумента обязательны: так Express узнаёт обработчик ошибок
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return sendError(res, err.status, err.code, err.message);
    log('api.error', { message: String(err?.message ?? err) });
    sendError(res, 500, 'internal_error', 'Внутренняя ошибка сервера');
  });

  return app;
}
