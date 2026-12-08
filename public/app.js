// Клиент filelab. Все данные с сервера выводятся через textContent / createElement,
// innerHTML нигде не используется: имя файла и сообщения об ошибках — недоверенный текст.

const $ = (id) => document.getElementById(id);
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const RESULT_URL_RE = /^\/api\/jobs\/[A-Za-z0-9_-]+\/results\/[^/?#]+$/;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const STATE_LABEL = { queued: 'в очереди', running: 'выполняется', succeeded: 'готово', failed: 'ошибка' };

let selectedId = null;
let detailKey = '';
let refreshing = false;
let timer = null;

// ---------- помощники ----------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = value;
    else node[key] = value;
  }
  node.append(...children);
  return node;
}

// Сервер отдаёт время в UTC (ISO, суффикс Z); показываем с явным обозначением пояса
const fmtTime = (iso) => (iso ? iso.replace('T', ' ').replace(/\.\d+Z$/, '') + ' UTC' : '—');

function fmtDuration(fromIso, toIso) {
  if (!fromIso || !toIso) return '—';
  return ((Date.parse(toIso) - Date.parse(fromIso)) / 1000).toFixed(2) + ' с';
}

function setMessage(node, text, kind = '') {
  node.textContent = text;
  node.className = kind;
}

async function api(path, options) {
  let response;
  try {
    response = await fetch(path, options);
  } catch {
    throw new Error('Нет связи с сервером');
  }
  // Nginx может ответить на 413 своей HTML-страницей, поэтому JSON разбираем осторожно
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const fallback = response.status === 413 ? 'Файл слишком большой' : `Ошибка сервера (${response.status})`;
    throw new Error(body?.message || fallback);
  }
  return body;
}

// ---------- сервер ----------

async function loadHealth() {
  try {
    const h = await api('/api/health');
    $('serverInfo').textContent = `Сервер: ${h.status}, версия ${h.version}, тема ${h.topic}`;
  } catch (e) {
    $('serverInfo').textContent = `Сервер недоступен: ${e.message}`;
  }
}

// ---------- список ----------

function renderJobs(jobs) {
  const rows = jobs.map((job) => {
    const link = el('a', { class: 'id', href: `#${job.id}`, title: job.id }, job.id.slice(0, 8));
    link.addEventListener('click', () => selectJob(job.id));
    return el(
      'tr',
      { class: job.id === selectedId ? 'selected' : '' },
      el('td', {}, link),
      el('td', {}, el('span', { class: `badge ${job.state}` }, STATE_LABEL[job.state] ?? job.state)),
      el('td', {}, fmtTime(job.createdAt)),
      el('td', {}, fmtDuration(job.createdAt, job.startedAt)),
      el('td', {}, fmtDuration(job.startedAt, job.finishedAt)),
      el('td', {}, job.files[0]?.name ?? '—'),
      el('td', {}, String(job.params?.windowFrames ?? '—')),
    );
  });
  $('jobsBody').replaceChildren(...rows);
}

// ---------- карточка задания ----------

function renderDetail(job) {
  const key = `${job.id}|${job.state}|${job.finishedAt}`;
  if (key === detailKey) return; // ничего не изменилось: не перерисовываем, чтобы картинка не мигала
  detailKey = key;

  $('detail').hidden = false;
  $('detailId').textContent = job.id;

  const rows = [
    ['Состояние', STATE_LABEL[job.state] ?? job.state],
    ['Принято', fmtTime(job.createdAt)],
    ['Начато', fmtTime(job.startedAt)],
    ['Закончено', fmtTime(job.finishedAt)],
    ['Файл', job.files[0] ? `${job.files[0].name} (${job.files[0].size} байт)` : '—'],
    ['windowFrames', String(job.params?.windowFrames ?? '—')],
  ];
  if (job.error) rows.push(['Ошибка', `${job.error.code}: ${job.error.message}`]);
  if (job.summary) {
    rows.push(['Отсчётов', String(job.summary.totalFrames)]);
    rows.push(['Окон', String(job.summary.windowCount)]);
    rows.push(['Частота', `${job.summary.sampleRate} Гц`]);
    rows.push(['Минимум / максимум', `${job.summary.peakMin} / ${job.summary.peakMax}`]);
  }
  const fields = [];
  for (const [name, value] of rows) {
    fields.push(el('dt', {}, name), el('dd', { class: name === 'Ошибка' ? 'error-text' : '' }, value));
  }
  $('detailFields').replaceChildren(...fields);

  const results = [];
  for (const r of job.results) {
    if (!RESULT_URL_RE.test(r.url)) continue; // ссылки принимаем только такого вида
    results.push(el('p', {}, el('a', { href: r.url, target: '_blank', rel: 'noopener' }, `${r.name} (${r.size} байт)`)));
    if (r.name === 'waveform.svg') {
      results.push(el('img', { src: r.url, alt: 'Огибающая звуковой записи' })); // SVG показываем через <img>: скрипты не выполняются
    }
  }
  $('detailResults').replaceChildren(...results);
}

async function selectJob(id) {
  selectedId = id;
  detailKey = '';
  history.replaceState(null, '', `#${id}`);
  await refreshAll();
}

// ---------- обновление ----------

async function refreshAll() {
  if (refreshing) return;
  refreshing = true;
  try {
    const { jobs } = await api('/api/jobs');
    renderJobs(jobs);
    setMessage($('listMessage'), jobs.length ? '' : 'Заданий пока нет');
    if (selectedId) {
      // Задание могло выпасть из последних 100 — тогда спрашиваем его отдельно
      const job = jobs.find((j) => j.id === selectedId) ?? (await api(`/api/jobs/${selectedId}`));
      renderDetail(job);
    }
  } catch (e) {
    setMessage($('listMessage'), e.message, 'error');
  } finally {
    refreshing = false;
  }
}

function applyAutoRefresh() {
  clearInterval(timer);
  timer = $('autoRefresh').checked ? setInterval(refreshAll, 2000) : null;
}

// ---------- отправка ----------

$('jobForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const msg = $('formMessage');
  const file = $('fileInput').files[0];
  const windowFrames = Number($('windowFrames').value);

  if (!file) return setMessage(msg, 'Выберите WAV-файл', 'error');
  if (file.size > MAX_FILE_BYTES) return setMessage(msg, 'Файл больше 10 MiB', 'error');
  if (!Number.isSafeInteger(windowFrames) || windowFrames < 1) {
    return setMessage(msg, 'windowFrames должен быть положительным целым числом', 'error');
  }

  const data = new FormData();
  data.append('files', file);
  data.append('params', JSON.stringify({ windowFrames }));

  $('submitBtn').disabled = true;
  try {
    // Content-Type не задаём: браузер сам добавит границы частей формы
    const job = await api('/api/jobs', { method: 'POST', body: data });
    setMessage(msg, `Задание принято: ${job.id}`, 'ok');
    await selectJob(job.id);
  } catch (e) {
    setMessage(msg, e.message, 'error');
  } finally {
    $('submitBtn').disabled = false;
  }
});

$('findForm').addEventListener('submit', async (event) => {
  event.preventDefault();
  const id = $('findId').value.trim();
  if (!ID_RE.test(id)) return setMessage($('listMessage'), 'Номер: латинские буквы, цифры, - и _', 'error');
  try {
    await api(`/api/jobs/${id}`); // проверяем, что такое задание есть
    setMessage($('listMessage'), '');
    await selectJob(id);
  } catch (e) {
    setMessage($('listMessage'), e.message, 'error');
  }
});

$('refreshBtn').addEventListener('click', refreshAll);
$('autoRefresh').addEventListener('change', applyAutoRefresh);

// ---------- старт: всё состояние берём с сервера ----------

const fromHash = location.hash.slice(1);
if (ID_RE.test(fromHash)) selectedId = fromHash;
loadHealth();
refreshAll();
applyAutoRefresh();
