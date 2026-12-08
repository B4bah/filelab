// Демонстрация для защиты: короткий пик, который теряется при прореживании, но виден в огибающей.
// Запуск: node tools/spike-demo.mjs [outDir]
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeEnvelope } from '../processor/envelope.mjs';
import { renderSvg } from '../processor/svg.mjs';

const outDir = process.argv[2] ?? 'demo-out';
const sampleRate = 8000;
const n = 200000;
const W = 200; // 1000 окон
const SPIKE_AT = 123457; // не кратно W, поэтому прореживание его не заденет
const SPIKE = 30000;

// Тихий детерминированный шум ±200 и один отсчёт-пик
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
const samples = new Int16Array(n);
for (let i = 0; i < n; i++) samples[i] = Math.round(200 * rnd());
samples[SPIKE_AT] = SPIKE;

// 1) честная огибающая min/max
const env = computeEnvelope(samples, W);

// 2) «наивное прореживание»: из каждого окна берём один отсчёт (первый)
const decimated = [];
for (let s = 0; s < n; s += W) {
  decimated.push({ startFrame: s, endFrame: Math.min(s + W, n), min: samples[s], max: samples[s] });
}

mkdirSync(outDir, { recursive: true });
const base = { sampleRate, totalFrames: n };
// Шкала одна и та же, чтобы картинки сравнимы
writeFileSync(join(outDir, 'envelope.svg'), renderSvg({ ...base, windows: env.windows }, { amplitude: 32768 }));
writeFileSync(join(outDir, 'decimated.svg'), renderSvg({ ...base, windows: decimated }, { amplitude: 32768 }));

const envPeak = Math.max(...env.windows.map((w) => w.max));
const decPeak = Math.max(...decimated.map((w) => w.max));
console.log(`пик в сигнале (отсчёт ${SPIKE_AT}): ${SPIKE}`);
console.log(`максимум по огибающей min/max:   ${envPeak}  ${envPeak === SPIKE ? '← пик виден' : ''}`);
console.log(`максимум после прореживания:      ${decPeak}  ${decPeak < SPIKE ? '← пик потерян' : ''}`);
console.log(`картинки: ${join(outDir, 'envelope.svg')}, ${join(outDir, 'decimated.svg')}`);
