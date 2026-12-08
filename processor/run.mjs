import { readFileSync, mkdirSync, openSync, writeSync, fsyncSync, closeSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseWav } from './wav.mjs';
import { computeEnvelope } from './envelope.mjs';
import { renderSvg } from './svg.mjs';
import { ProcessingError } from './errors.mjs';

// Запись через временный файл + rename: читатель никогда не увидит половину файла.
function writeAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  const fd = openSync(tmp, 'w');
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
}

export function processFile(inputPath, windowFrames, outDir) {
  const wav = parseWav(readFileSync(inputPath));
  const env = computeEnvelope(wav.samples, windowFrames);

  const doc = {
    sampleRate: wav.sampleRate,
    totalFrames: wav.frames,
    durationSeconds: wav.frames / wav.sampleRate,
    windowFrames: env.windowFrames,
    windowCount: env.windowCount,
    windows: env.windows,
  };

  mkdirSync(outDir, { recursive: true });
  writeAtomic(join(outDir, 'envelope.json'), JSON.stringify(doc) + '\n');
  writeAtomic(join(outDir, 'waveform.svg'), renderSvg(doc));

  return {
    sampleRate: doc.sampleRate,
    totalFrames: doc.totalFrames,
    windowFrames: doc.windowFrames,
    windowCount: doc.windowCount,
    peakMin: Math.min(...env.windows.map((w) => w.min)),
    peakMax: Math.max(...env.windows.map((w) => w.max)),
  };
}

// CLI: node processor/run.mjs <input.wav> <windowFrames> <outDir>
// Код выхода: 0 — успех, 2 — плохой вход (JSON с code в stderr), 1 — внутренняя ошибка.
async function main() {
  const [input, windowArg, outDir] = process.argv.slice(2);
  try {
    if (!input || windowArg === undefined || !outDir) {
      throw new ProcessingError('usage', 'Использование: run.mjs <input.wav> <windowFrames> <outDir>');
    }
    if (!/^[1-9][0-9]{0,15}$/.test(windowArg)) {
      throw new ProcessingError('bad_window', 'windowFrames должен быть положительным целым числом');
    }
    // ТЕСТОВАЯ задержка перед предметной операцией: нужна только чтобы успеть увидеть
    // состояние running и проверить очередь, тайм-аут и аварии. Это не полезное вычисление.
    const testDelayMs = Number(process.env.TEST_DELAY_MS ?? 0);
    if (testDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, testDelayMs));
    const summary = processFile(input, Number(windowArg), outDir);
    process.stdout.write(JSON.stringify(summary) + '\n');
  } catch (e) {
    if (e instanceof ProcessingError) {
      process.stderr.write(JSON.stringify({ code: e.code, message: e.message }) + '\n');
      process.exitCode = 2;
    } else {
      process.stderr.write(JSON.stringify({ code: 'internal_error', message: String(e?.message ?? e) }) + '\n');
      process.exitCode = 1;
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main();
