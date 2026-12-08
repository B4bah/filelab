import { fail } from './errors.mjs';

export const MAX_WINDOWS = 2000;

// Окна [startFrame, endFrame): endFrame НЕ входит в окно.
// Последнее окно может быть короче остальных.
export function computeEnvelope(samples, windowFrames) {
  const n = samples.length;

  if (!Number.isSafeInteger(windowFrames) || windowFrames < 1) {
    fail('bad_window', 'windowFrames должен быть положительным целым числом');
  }
  if (n === 0) fail('empty', 'Запись пустая');
  if (windowFrames > n) {
    fail('window_too_large', `windowFrames (${windowFrames}) больше числа отсчётов (${n})`);
  }
  const windowCount = Math.ceil(n / windowFrames);
  if (windowCount > MAX_WINDOWS) {
    fail('too_many_windows', `Получилось ${windowCount} окон, максимум ${MAX_WINDOWS}`);
  }

  const windows = [];
  for (let start = 0; start < n; start += windowFrames) {
    const end = Math.min(start + windowFrames, n);
    let min = samples[start];
    let max = min;
    for (let i = start + 1; i < end; i++) {
      const v = samples[i];
      if (v < min) min = v;
      if (v > max) max = v;
    }
    windows.push({ startFrame: start, endFrame: end, min, max });
  }
  return { windowFrames, windowCount, windows };
}
