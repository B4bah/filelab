import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Собирает WAV-файл в памяти. Параметры header нужны, чтобы делать заведомо плохие файлы для тестов.
export function makeWav(samples, sampleRate = 8000, header = {}) {
  const { audioFormat = 1, channels = 1, bitsPerSample = 16 } = header;
  const dataSize = samples.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'latin1');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'latin1');
  buf.write('fmt ', 12, 'latin1');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(audioFormat, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE((sampleRate * channels * bitsPerSample) / 8, 28);
  buf.writeUInt16LE((channels * bitsPerSample) / 8, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36, 'latin1');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) buf.writeInt16LE(samples[i], 44 + 2 * i);
  return buf;
}

// CLI: node tools/make-wav.mjs contract|sine <out.wav>
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [kind, out] = process.argv.slice(2);
  if (!kind || !out) {
    console.error('Использование: make-wav.mjs contract|sine <out.wav>');
    process.exit(64);
  }
  let samples;
  if (kind === 'contract') {
    samples = [-4, 1, 3, -2, 0]; // контрольный пример из ТЗ
  } else if (kind === 'sine') {
    samples = Array.from({ length: 80000 }, (_, i) => Math.round(12000 * Math.sin((2 * Math.PI * 440 * i) / 8000) * Math.exp(-i / 60000)));
  } else {
    console.error('Неизвестный вид: ' + kind);
    process.exit(64);
  }
  writeFileSync(out, makeWav(samples));
  console.log(`записан ${out}: ${samples.length} отсчётов`);
}
