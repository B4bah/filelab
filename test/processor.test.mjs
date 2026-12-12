import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parseWav } from '../processor/wav.mjs';
import { computeEnvelope, MAX_WINDOWS } from '../processor/envelope.mjs';
import { renderSvg } from '../processor/svg.mjs';
import { processFile } from '../processor/run.mjs';
import { makeWav } from '../tools/make-wav.mjs';

const RUN = fileURLToPath(new URL('../processor/run.mjs', import.meta.url));
const tmp = () => mkdtempSync(join(tmpdir(), 'filelab-test-'));
const codeOf = (fn) => {
  try {
    fn();
  } catch (e) {
    return e.code;
  }
  return null;
};

test('контрольный пример из ТЗ: -4,1,3,-2,0 и окно 2', () => {
  const { samples } = parseWav(makeWav([-4, 1, 3, -2, 0]));
  const env = computeEnvelope(samples, 2);
  assert.deepEqual(env.windows.map((w) => w.min), [-4, -2, 0]);
  assert.deepEqual(env.windows.map((w) => w.max), [1, 3, 0]);
  assert.deepEqual(env.windows.at(-1), { startFrame: 4, endFrame: 5, min: 0, max: 0 }); // один отсчёт
  assert.equal(env.windowCount, 3);
});

test('граничные размеры окна', () => {
  const s = Int16Array.from([5, -5, 7]);
  assert.equal(computeEnvelope(s, 3).windowCount, 1); // окно = вся запись
  assert.equal(computeEnvelope(s, 1).windowCount, 3); // окно = один отсчёт
});

test('плохие значения windowFrames', () => {
  const s = new Int16Array(10);
  for (const bad of [0, -1, 1.5, NaN, '2', null]) {
    assert.equal(codeOf(() => computeEnvelope(s, bad)), 'bad_window', String(bad));
  }
  assert.equal(codeOf(() => computeEnvelope(s, 11)), 'window_too_large');
});

test('ограничение на число окон', () => {
  assert.equal(computeEnvelope(new Int16Array(MAX_WINDOWS), 1).windowCount, MAX_WINDOWS);
  assert.equal(codeOf(() => computeEnvelope(new Int16Array(MAX_WINDOWS + 1), 1)), 'too_many_windows');
});

test('крайние значения int16 не искажаются', () => {
  const { samples } = parseWav(makeWav([-32768, 32767, 0]));
  const env = computeEnvelope(samples, 3);
  assert.equal(env.windows[0].min, -32768);
  assert.equal(env.windows[0].max, 32767);
});

test('WAV: отказ на плохих заголовках и данных', () => {
  assert.equal(codeOf(() => parseWav(Buffer.from('hello world, definitely not wav'))), 'not_wav');
  assert.equal(codeOf(() => parseWav(makeWav([1, 2], 8000, { channels: 2 }))), 'unsupported_format');
  assert.equal(codeOf(() => parseWav(makeWav([1, 2], 8000, { bitsPerSample: 8 }))), 'unsupported_format');
  assert.equal(codeOf(() => parseWav(makeWav([1, 2], 8000, { audioFormat: 3 }))), 'unsupported_format');
  assert.equal(codeOf(() => parseWav(makeWav([]))), 'empty');
  const cut = makeWav([1, 2, 3, 4]).subarray(0, 44 + 3); // файл обрезан посреди данных
  assert.equal(codeOf(() => parseWav(cut)), 'truncated');
});

test('WAV: посторонний блок LIST нечётного размера перед data пропускается', () => {
  const plain = makeWav([10, -20, 30]);
  const list = Buffer.concat([Buffer.from('LIST'), Buffer.from([3, 0, 0, 0]), Buffer.from('abc'), Buffer.from([0])]); // 3 байта + паддинг
  const buf = Buffer.concat([plain.subarray(0, 36), list, plain.subarray(36)]);
  buf.writeUInt32LE(buf.length - 8, 4);
  assert.deepEqual([...parseWav(buf).samples], [10, -20, 30]);
});

test('короткий пик виден в огибающей, но теряется при прореживании', () => {
  const n = 100000;
  const W = 1000;
  const samples = new Int16Array(n);
  samples[12345] = 30000; // 12345 не кратно 1000
  const env = computeEnvelope(samples, W);
  assert.equal(Math.max(...env.windows.map((w) => w.max)), 30000);
  const decimated = Array.from({ length: n / W }, (_, k) => samples[k * W]);
  assert.equal(Math.max(...decimated), 0);
});

test('SVG: структура, шкалы и отсутствие NaN', () => {
  const doc = { sampleRate: 8000, totalFrames: 5, windows: computeEnvelope(Int16Array.from([-4, 1, 3, -2, 0]), 2).windows };
  const svg = renderSvg(doc);
  assert.ok(svg.startsWith('<?xml'));
  assert.ok(svg.trimEnd().endsWith('</svg>'));
  assert.ok(svg.includes('viewBox'));
  assert.ok(svg.includes('Амплитуда'));
  assert.ok(!svg.includes('NaN') && !svg.includes('undefined'));
  assert.equal((svg.match(/V/g) ?? []).length, 3); // по отрезку на окно
});

test('SVG: тихая запись и окно с min == max не ломают рисунок', () => {
  const win = computeEnvelope(new Int16Array(10), 5); // сплошная тишина
  const svg = renderSvg({ sampleRate: 8000, totalFrames: 10, windows: win.windows });
  assert.ok(!svg.includes('NaN'));
});

test('processFile: пишет оба файла и ничего лишнего', () => {
  const dir = tmp();
  const input = join(dir, 'in.wav');
  writeFileSync(input, makeWav([-4, 1, 3, -2, 0]));
  const out = join(dir, 'out');
  const summary = processFile(input, 2, out);
  assert.deepEqual(readdirSync(out).sort(), ['envelope.json', 'waveform.svg']); // без *.tmp
  const doc = JSON.parse(readFileSync(join(out, 'envelope.json'), 'utf8'));
  assert.equal(doc.windowCount, 3);
  assert.equal(doc.totalFrames, 5);
  assert.equal(summary.peakMin, -4);
  assert.equal(summary.peakMax, 3);
});

test('CLI: код 2 и JSON с code при плохом входе, результатов нет', () => {
  const dir = tmp();
  const input = join(dir, 'in.wav');
  writeFileSync(input, makeWav([1, 2, 3]));
  const out = join(dir, 'out');

  const badWindow = spawnSync(process.execPath, [RUN, input, '0', out], { encoding: 'utf8' });
  assert.equal(badWindow.status, 2);
  assert.equal(JSON.parse(badWindow.stderr).code, 'bad_window');

  writeFileSync(input, 'not a wav at all');
  const badFile = spawnSync(process.execPath, [RUN, input, '2', out], { encoding: 'utf8' });
  assert.equal(badFile.status, 2);
  assert.equal(JSON.parse(badFile.stderr).code, 'not_wav');
  assert.equal(existsSync(join(out, 'envelope.json')), false);
});

test('CLI: успешный запуск, код 0', () => {
  const dir = tmp();
  const input = join(dir, 'in.wav');
  writeFileSync(input, makeWav([-4, 1, 3, -2, 0]));
  const res = spawnSync(process.execPath, [RUN, input, '2', join(dir, 'out')], { encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.equal(JSON.parse(res.stdout).windowCount, 3);
});

test('SVG: короткая запись получает читаемые деления, длинная — круглые', () => {
  const tiny = renderSvg({ sampleRate: 8000, totalFrames: 5, windows: computeEnvelope(Int16Array.from([-4, 1, 3, -2, 0]), 2).windows });
  assert.ok(tiny.includes('мс'), 'время короткой записи в миллисекундах');
  assert.ok(!tiny.includes('0.000 с'));
  const long = renderSvg({ sampleRate: 8000, totalFrames: 80000, windows: computeEnvelope(new Int16Array(80000), 80).windows });
  for (const label of ['>20000<', '>40000<', '>80000<', '>2.500 с<', '>10.000 с<']) assert.ok(long.includes(label), label);
});
