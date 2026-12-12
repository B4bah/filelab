// SVG-обзор огибающей: одно окно = один вертикальный отрезок от min до max.
// В SVG попадают только числа и фиксированные подписи, пользовательских строк нет.

const W = 1200;
const H = 480;
const M = { left: 84, right: 24, top: 40, bottom: 76 };

const r = (v) => Number(v.toFixed(2));

// «Круглый» шаг делений (1, 2, 5 × 10^k), но не меньше одного отсчёта
function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return Math.max(1, (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p);
}

// Время под отсчётом: секунды для длинных записей, миллисекунды для коротких
function fmtTime(frame, sampleRate) {
  if (frame === 0) return '0 с';
  const s = frame / sampleRate;
  if (s >= 1) return `${s.toFixed(3)} с`;
  const ms = s * 1000;
  return `${ms.toFixed(ms >= 100 ? 0 : ms >= 10 ? 1 : 3)} мс`;
}

// opts.amplitude — задать шкалу вручную (нужно для сравнения двух картинок)
export function renderSvg({ sampleRate, totalFrames, windows }, opts = {}) {
  const plotW = W - M.left - M.right;
  const plotH = H - M.top - M.bottom;

  let peak = 0;
  for (const w of windows) peak = Math.max(peak, Math.abs(w.min), Math.abs(w.max));
  const A = Math.max(1, opts.amplitude ?? peak); // шкала симметрична: [-A, A]

  const x = (frame) => M.left + (frame / totalFrames) * plotW;
  const y = (v) => M.top + ((A - v) / (2 * A)) * plotH;

  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" font-family="sans-serif" font-size="13">`,
  );
  out.push('<title>Огибающая звуковой записи: минимум и максимум по окнам</title>');
  out.push(`<rect width="${W}" height="${H}" fill="#ffffff"/>`);

  // Горизонтальные линии сетки и подписи оси Y
  const yTicks = A >= 2 ? [A, A / 2, 0, -A / 2, -A] : [A, 0, -A];
  for (const v of yTicks) {
    const yy = r(y(v));
    const stroke = v === 0 ? '#888888' : '#e3e3e3';
    out.push(`<line x1="${M.left}" y1="${yy}" x2="${W - M.right}" y2="${yy}" stroke="${stroke}"/>`);
    out.push(`<text x="${M.left - 8}" y="${r(yy + 4)}" text-anchor="end" fill="#333">${Math.round(v)}</text>`);
  }

  // Вертикальные линии сетки и подписи оси X: отсчёты и время
  const step = niceStep(totalFrames / 4);
  const xTicks = [];
  for (let f = 0; f <= totalFrames; f += step) xTicks.push(f);
  if (totalFrames - xTicks.at(-1) >= step / 2) xTicks.push(totalFrames); // подписываем и правый край
  for (const frame of xTicks) {
    const xx = r(x(frame));
    out.push(`<line x1="${xx}" y1="${M.top}" x2="${xx}" y2="${H - M.bottom}" stroke="#eeeeee"/>`);
    const anchor = frame === 0 ? 'start' : frame === totalFrames ? 'end' : 'middle';
    out.push(`<text x="${xx}" y="${H - M.bottom + 18}" text-anchor="${anchor}" fill="#333">${frame}</text>`);
    out.push(`<text x="${xx}" y="${H - M.bottom + 34}" text-anchor="${anchor}" fill="#777">${fmtTime(frame, sampleRate)}</text>`);
  }

  // Рамка и названия осей
  out.push(
    `<rect x="${M.left}" y="${M.top}" width="${plotW}" height="${plotH}" fill="none" stroke="#999999"/>`,
  );
  out.push(
    `<text x="${M.left + plotW / 2}" y="${H - 14}" text-anchor="middle" fill="#333">Отсчёты (frame) и время</text>`,
  );
  out.push(
    `<text transform="translate(18 ${M.top + plotH / 2}) rotate(-90)" text-anchor="middle" fill="#333">Амплитуда (int16)</text>`,
  );
  out.push(
    `<text x="${M.left}" y="${M.top - 14}" fill="#333">Окон: ${windows.length}, отсчётов: ${totalFrames}, частота: ${sampleRate} Гц</text>`,
  );

  // Сама огибающая: один путь, по отрезку на окно
  const strokeWidth = r(Math.min(6, Math.max(1, (plotW / windows.length) * 0.9)));
  let d = '';
  for (const w of windows) {
    const cx = r(x((w.startFrame + w.endFrame) / 2));
    let top = y(w.max);
    let bottom = y(w.min);
    if (bottom - top < 1) {
      // min == max: без этого отрезок нулевой длины не нарисуется
      const mid = (top + bottom) / 2;
      top = mid - 0.5;
      bottom = mid + 0.5;
    }
    d += `M${cx} ${r(top)}V${r(bottom)}`;
  }
  out.push(`<path d="${d}" stroke="#1f6feb" stroke-width="${strokeWidth}" fill="none"/>`);

  out.push('</svg>');
  return out.join('\n') + '\n';
}
