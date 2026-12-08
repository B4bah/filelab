import { fail } from './errors.mjs';

// Строгий разбор WAV: только PCM, 1 канал, 16 бит.
// Возвращает { sampleRate, frames, samples: Int16Array }.
export function parseWav(buf) {
  if (buf.length === 0) fail('empty', 'Файл пустой');
  if (
    buf.length < 12 ||
    buf.toString('latin1', 0, 4) !== 'RIFF' ||
    buf.toString('latin1', 8, 12) !== 'WAVE'
  ) {
    fail('not_wav', 'Файл не является WAV: нет заголовка RIFF/WAVE');
  }

  let fmt = null;
  let data = null;
  let pos = 12;

  // RIFF = последовательность блоков: 4 байта имя, 4 байта размер, тело.
  // Нечётный блок дополняется одним байтом; неизвестные блоки (LIST и др.) пропускаем.
  while (pos + 8 <= buf.length) {
    const id = buf.toString('latin1', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;

    if (id === 'fmt ' && !fmt) {
      if (size < 16 || body + 16 > buf.length) fail('bad_wav', 'Повреждён блок fmt');
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data' && !data) {
      if (body + size > buf.length) {
        fail('truncated', 'Блок data длиннее файла: запись обрезана');
      }
      data = { offset: body, size };
    }
    pos = body + size + (size & 1);
  }

  if (!fmt) fail('bad_wav', 'В файле нет блока fmt');
  if (!data) fail('bad_wav', 'В файле нет блока data');
  if (fmt.audioFormat !== 1) fail('unsupported_format', 'Нужен несжатый PCM (формат 1)');
  if (fmt.channels !== 1) fail('unsupported_format', 'Нужна моно-запись (1 канал)');
  if (fmt.bitsPerSample !== 16) fail('unsupported_format', 'Нужна разрядность 16 бит');
  if (fmt.sampleRate === 0) fail('bad_wav', 'Нулевая частота дискретизации');
  if (data.size % 2 !== 0) fail('bad_wav', 'Размер data не кратен размеру отсчёта');

  const frames = data.size / 2;
  if (frames === 0) fail('empty', 'Запись пустая: в блоке data нет отсчётов');

  // readInt16LE вместо Int16Array поверх Buffer: не зависим от выравнивания и порядка байт
  const samples = new Int16Array(frames);
  for (let i = 0; i < frames; i++) samples[i] = buf.readInt16LE(data.offset + 2 * i);

  return { sampleRate: fmt.sampleRate, frames, samples };
}
