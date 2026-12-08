import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

function intEnv(name, def, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new Error(`Неверное значение ${name}=${raw}: нужно целое от ${min} до ${max}`);
  }
  return n;
}

function readVersion() {
  try {
    return readFileSync(fileURLToPath(new URL('../VERSION', import.meta.url)), 'utf8').trim() || 'unknown';
  } catch {
    return 'unknown';
  }
}

const dataDir = resolve(process.env.DATA_DIR ?? '/var/lib/filelab');

export const config = {
  topic: '13',
  version: readVersion(),
  host: process.env.HOST ?? '127.0.0.1',
  port: intEnv('PORT', 3000, { min: 0, max: 65535 }),
  dataDir,
  dbFile: join(dataDir, 'filelab.db'),
  tmpDir: join(dataDir, 'tmp'),
  staticDir: process.env.STATIC_DIR ? resolve(process.env.STATIC_DIR) : null, // в проде статику отдаёт Nginx
  maxConcurrency: intEnv('MAX_CONCURRENCY', 1, { min: 1, max: 16 }),
  jobTimeoutMs: intEnv('JOB_TIMEOUT_MS', 120_000),
  shutdownGraceMs: intEnv('SHUTDOWN_GRACE_MS', 8_000, { min: 0 }),
  pollMs: intEnv('POLL_MS', 500, { min: 10 }),
  testDelayMs: intEnv('TEST_DELAY_MS', 0, { min: 0 }),
};

export const LIMITS = {
  maxFileBytes: 10 * 1024 * 1024,
  maxTotalBytes: 50 * 1024 * 1024,
  maxFiles: 10,
};

// Пути строим только из идентификатора, который выдал сервер, а не из пользовательского ввода
export function jobDirs(id) {
  const root = join(dataDir, 'jobs', id);
  return { root, in: join(root, 'in'), out: join(root, 'out') };
}

export const RESULT_NAMES = ['envelope.json', 'waveform.svg'];
