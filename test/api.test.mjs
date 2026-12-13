import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeWav } from '../tools/make-wav.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CONTRACT = makeWav([-4, 1, 3, -2, 0]);

// ---------- запуск настоящих процессов ----------

function start(script, env) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(ROOT, script)], {
    env: { ...process.env, HOST: '127.0.0.1', POLL_MS: '30', SHUTDOWN_GRACE_MS: '100', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const events = [];
  let buf = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try { events.push(JSON.parse(line)); } catch { /* не JSON */ }
    }
  });
  child.stderr.on('data', (d) => {
    if (stderr.length < 16 * 1024) stderr += d.toString();
  });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  return {
    child,
    events,
    exited,
    async waitEvent(name, pred = () => true, ms = 8000) {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const e = events.find((x) => x.event === name && pred(x));
        if (e) return e;
        await sleep(15);
      }
      throw new Error(`нет события ${name}; было: ${events.map((x) => x.event).join(', ')}; stderr: ${stderr.trim().slice(-2000) || '(пусто)'}`);
    },
  };
}

async function setup({ worker = {}, startWorker = true } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'filelab-data-'));
  const procs = [];
  const env = {
    dataDir,
    procs,
    startApi: async () => {
      const api = start('server.mjs', { DATA_DIR: dataDir, PORT: '0' });
      procs.push(api);
      const listening = await api.waitEvent('api.listening');
      return { api, base: `http://127.0.0.1:${listening.port}` };
    },
    startWorker: async (extra = {}) => {
      const w = start('worker.mjs', { DATA_DIR: dataDir, ...worker, ...extra });
      procs.push(w);
      await w.waitEvent('worker.started');
      return w;
    },
    async close() {
      for (const p of procs) {
        p.child.kill('SIGKILL');
        for (const e of p.events) if (e.event === 'job.started' && e.pid) { try { process.kill(e.pid, 'SIGKILL'); } catch { /* уже нет */ } }
      }
      await Promise.all(procs.map((p) => p.exited));
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
  Object.assign(env, await env.startApi());
  if (startWorker) env.worker = await env.startWorker();
  return env;
}

// ---------- HTTP-помощники ----------

async function submit(base, wav, params, { name = 'sound.wav', extraFiles = 0 } = {}) {
  const fd = new FormData();
  fd.append('files', new Blob([wav]), name);
  for (let i = 0; i < extraFiles; i++) fd.append('files', new Blob([wav]), `extra${i}.wav`);
  if (params !== undefined) fd.append('params', typeof params === 'string' ? params : JSON.stringify(params));
  const res = await fetch(`${base}/api/jobs`, { method: 'POST', body: fd });
  return { status: res.status, body: await res.json() };
}
const getJob = async (base, id) => (await fetch(`${base}/api/jobs/${id}`)).json();

async function waitJob(base, id, pred, ms = 10000) {
  const end = Date.now() + ms;
  let job;
  while (Date.now() < end) {
    job = await getJob(base, id);
    if (pred(job)) return job;
    await sleep(25);
  }
  throw new Error(`таймаут ожидания задания ${id}, последнее состояние: ${job?.state}`);
}
const isFinal = (j) => j?.state === 'succeeded' || j?.state === 'failed';

// Процесс «ушёл», если его нет или он зомби (в контейнере некому его подобрать)
function isGone(pid) {
  try {
    return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1].startsWith('Z');
  } catch {
    return true;
  }
}

const T = { timeout: 40000 };

test('systemd даёт worker управлять остановкой дочерних процессов', () => {
  const service = readFileSync(join(ROOT, 'deploy/filelab-worker.service'), 'utf8');
  const env = readFileSync(join(ROOT, 'deploy/filelab.env'), 'utf8');
  assert.match(service, /^KillMode=mixed$/m);
  const timeoutSec = Number(service.match(/^TimeoutStopSec=(\d+)$/m)?.[1]);
  const graceMs = Number(env.match(/^SHUTDOWN_GRACE_MS=(\d+)$/m)?.[1]);
  assert.ok(Number.isFinite(timeoutSec) && Number.isFinite(graceMs));
  assert.ok(timeoutSec * 1000 > graceMs + 3000,
    'TimeoutStopSec должен покрывать grace period worker и его ожидание завершения дочерних процессов');
});

// ---------- тесты ----------

test('health и успешное задание от приёма до скачивания', T, async () => {
  const e = await setup();
  try {
    const health = await (await fetch(`${e.base}/api/health`)).json();
    assert.deepEqual(health, { status: 'ok', version: readFileSync(join(ROOT, 'VERSION'), 'utf8').trim(), topic: '13' });

    const sub = await submit(e.base, CONTRACT, { windowFrames: 2 }, { name: 'звук.wav' });
    assert.equal(sub.status, 202);
    assert.equal(sub.body.state, 'queued');
    assert.match(sub.body.id, /^[A-Za-z0-9_-]{1,128}$/);

    const job = await waitJob(e.base, sub.body.id, isFinal);
    assert.equal(job.state, 'succeeded');
    assert.equal(job.error, null);
    assert.ok(job.createdAt.endsWith('Z') && job.startedAt.endsWith('Z') && job.finishedAt.endsWith('Z'));
    assert.equal(job.files[0].name, 'звук.wav'); // кириллица в имени не портится
    assert.deepEqual(job.results.map((r) => r.name), ['envelope.json', 'waveform.svg']);
    assert.equal(job.results[0].url, `/api/jobs/${job.id}/results/envelope.json`);

    const env = await (await fetch(e.base + job.results[0].url)).json();
    assert.deepEqual(env.windows.map((w) => w.min), [-4, -2, 0]);
    assert.deepEqual(env.windows.map((w) => w.max), [1, 3, 0]);

    const svg = await fetch(e.base + job.results[1].url);
    assert.match(svg.headers.get('content-type'), /image\/svg\+xml/);
    assert.ok(svg.headers.get('content-security-policy').includes('sandbox'));
    assert.equal(svg.headers.get('x-content-type-options'), 'nosniff');
    assert.ok((await svg.text()).includes('<svg'));

    // журнал: по номеру задания видно принято → начато (с PID) → завершено
    const events = [...e.api.events, ...e.worker.events].filter((x) => x.jobId === job.id).map((x) => x.event);
    assert.deepEqual(events, ['job.accepted', 'job.started', 'job.succeeded']);
    assert.ok(e.worker.events.find((x) => x.event === 'job.started').pid > 0);

    const list = await (await fetch(`${e.base}/api/jobs`)).json();
    assert.equal(list.jobs[0].id, job.id);
  } finally {
    await e.close();
  }
});

test('приём: неверные параметры и файлы дают 400 и не создают заданий', T, async () => {
  const e = await setup({ startWorker: false });
  try {
    const cases = [
      ['params не JSON', await submit(e.base, CONTRACT, '{oops')],
      ['params не объект', await submit(e.base, CONTRACT, '[1]')],
      ['windowFrames = 0', await submit(e.base, CONTRACT, { windowFrames: 0 })],
      ['windowFrames строкой', await submit(e.base, CONTRACT, { windowFrames: '2' })],
      ['windowFrames дробный', await submit(e.base, CONTRACT, { windowFrames: 1.5 })],
      ['нет params', await submit(e.base, CONTRACT, undefined)],
      ['два файла', await submit(e.base, CONTRACT, { windowFrames: 2 }, { extraFiles: 1 })],
    ];
    for (const [what, r] of cases) {
      assert.equal(r.status, 400, what);
      assert.ok(r.body.code && r.body.message, what);
      assert.deepEqual(r.body.error, { code: r.body.code, message: r.body.message }, what); // вложенный вид как в api-examples.json
    }
    const noFiles = await fetch(`${e.base}/api/jobs`, { method: 'POST', body: new FormData() });
    assert.equal(noFiles.status, 400);

    assert.deepEqual((await (await fetch(`${e.base}/api/jobs`)).json()).jobs, []);
  } finally {
    await e.close();
  }
});

test('файл больше 10 MiB: 413, сервер остаётся жив', T, async () => {
  const e = await setup({ startWorker: false });
  try {
    const big = await submit(e.base, Buffer.alloc(11 * 1024 * 1024), { windowFrames: 2 });
    assert.equal(big.status, 413);
    assert.equal(big.body.code, 'too_large');
    assert.equal((await fetch(`${e.base}/api/health`)).status, 200);
    assert.equal((await submit(e.base, CONTRACT, { windowFrames: 2 })).status, 202);
  } finally {
    await e.close();
  }
});

test('плохое содержимое даёт failed, а очередь не зависает', T, async () => {
  const e = await setup();
  try {
    const bad = [
      ['garbage', Buffer.from('это совсем не wav'), { windowFrames: 2 }, 'not_wav'],
      ['empty', Buffer.alloc(0), { windowFrames: 2 }, 'empty'],
      ['stereo', makeWav([1, 2, 3, 4], 8000, { channels: 2 }), { windowFrames: 2 }, 'unsupported_format'],
      ['window > frames', CONTRACT, { windowFrames: 6 }, 'window_too_large'],
      ['too many windows', makeWav(new Array(2001).fill(1)), { windowFrames: 1 }, 'too_many_windows'],
    ];
    const ids = [];
    for (const [, wav, params] of bad) ids.push((await submit(e.base, wav, params)).body.id);
    const okId = (await submit(e.base, CONTRACT, { windowFrames: 2 })).body.id; // идёт ПОСЛЕ всех плохих

    for (let i = 0; i < bad.length; i++) {
      const job = await waitJob(e.base, ids[i], isFinal);
      assert.equal(job.state, 'failed', bad[i][0]);
      assert.equal(job.error.code, bad[i][3], bad[i][0]);
      assert.deepEqual(job.results, []);
      assert.ok(job.error.message.length > 0);
    }
    assert.equal((await waitJob(e.base, okId, isFinal)).state, 'succeeded');
  } finally {
    await e.close();
  }
});

test('404 и защита от выхода за каталог', T, async () => {
  const e = await setup({ startWorker: false });
  try {
    const { body } = await submit(e.base, CONTRACT, { windowFrames: 2 });
    const get = (path) => fetch(e.base + path);

    assert.equal((await get('/api/jobs/no-such-job')).status, 404);
    assert.equal((await get('/api/jobs/..%2F..%2Fetc')).status, 404);
    assert.equal((await get(`/api/jobs/${body.id}/results/envelope.json`)).status, 404); // ещё не готово
    assert.equal((await get(`/api/jobs/${body.id}/results/..%2Fin%2Finput.wav`)).status, 404);
    assert.equal((await get('/api/nothing')).status, 404);

    await e.startWorker();
    await waitJob(e.base, body.id, isFinal);
    assert.equal((await get(`/api/jobs/${body.id}/results/..%2Fin%2Finput.wav`)).status, 404);
    assert.equal((await get(`/api/jobs/${body.id}/results/other.txt`)).status, 404);
  } finally {
    await e.close();
  }
});

async function runConcurrency(limit) {
  const e = await setup({ worker: { MAX_CONCURRENCY: String(limit), TEST_DELAY_MS: '300' } });
  try {
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push((await submit(e.base, CONTRACT, { windowFrames: 2 })).body.id);
    let maxRunning = 0;
    for (;;) {
      const { jobs } = await (await fetch(`${e.base}/api/jobs`)).json();
      const byId = new Map(jobs.map((job) => [job.id, job]));
      maxRunning = Math.max(maxRunning, ids.filter((id) => byId.get(id)?.state === 'running').length);
      if (ids.every((id) => isFinal(byId.get(id)))) break;
      await sleep(15);
    }
    const jobs = await Promise.all(ids.map((id) => getJob(e.base, id)));
    assert.ok(jobs.every((j) => j.state === 'succeeded'));
    // API отвечал всё это время (иначе цикл выше завис бы), порядок старта = порядок приёма
    const byCreated = [...jobs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    for (let i = 1; i < byCreated.length; i++) assert.ok(byCreated[i - 1].startedAt <= byCreated[i].startedAt);
    return maxRunning;
  } finally {
    await e.close();
  }
}

test('лимит 1: одновременно выполняется не более одного', T, async () => {
  assert.equal(await runConcurrency(1), 1);
});

test('лимит 2: не более двух, и два реально наблюдаются', T, async () => {
  assert.equal(await runConcurrency(2), 2);
});

test('остановленный обработчик: API показывает очередь, после запуска всё выполняется', T, async () => {
  const e = await setup({ startWorker: false });
  try {
    const ids = [];
    for (let i = 0; i < 2; i++) ids.push((await submit(e.base, CONTRACT, { windowFrames: 2 })).body.id);
    const { jobs } = await (await fetch(`${e.base}/api/jobs`)).json();
    assert.deepEqual(jobs.map((j) => j.state), ['queued', 'queued']);
    await e.startWorker();
    for (const id of ids) assert.equal((await waitJob(e.base, id, isFinal)).state, 'succeeded');
  } finally {
    await e.close();
  }
});

test('перезапуск API не прерывает работу обработчика', T, async () => {
  const e = await setup({ worker: { TEST_DELAY_MS: '1200' } });
  try {
    const { body } = await submit(e.base, CONTRACT, { windowFrames: 2 });
    await waitJob(e.base, body.id, (j) => j.state === 'running');
    e.api.child.kill('SIGKILL');
    await e.api.exited;

    const { base } = await e.startApi(); // новый API на том же каталоге данных
    const job = await waitJob(base, body.id, isFinal);
    assert.equal(job.state, 'succeeded');
    assert.equal(e.worker.events.filter((x) => x.event === 'worker.recovered').length, 1); // воркер не перезапускался
  } finally {
    await e.close();
  }
});

test('kill -9 обработчика: running становится failed/interrupted, очередь продолжается', T, async () => {
  const e = await setup({ worker: { TEST_DELAY_MS: '3000' } });
  try {
    const a = (await submit(e.base, CONTRACT, { windowFrames: 2 })).body.id;
    const b = (await submit(e.base, CONTRACT, { windowFrames: 2 })).body.id;
    await waitJob(e.base, a, (j) => j.state === 'running');
    const pidA = (await e.worker.waitEvent('job.started', (x) => x.jobId === a)).pid;
    assert.equal((await getJob(e.base, b)).state, 'queued');

    e.worker.child.kill('SIGKILL');
    await e.worker.exited;
    assert.equal(isGone(pidA), false, 'без systemd дочерний процесс-сирота ещё жив');

    const w2 = await e.startWorker({ TEST_DELAY_MS: '200' });
    await w2.waitEvent('recovery.kill_orphan', (x) => x.jobId === a);
    const jobA = await waitJob(e.base, a, isFinal);
    assert.equal(jobA.state, 'failed');
    assert.equal(jobA.error.code, 'interrupted');
    assert.equal(isGone(pidA), true, 'сирота должен быть убит до объявления interrupted');

    assert.equal((await waitJob(e.base, b, isFinal)).state, 'succeeded'); // ожидавшее задание не потеряно
  } finally {
    await e.close();
  }
});

test('тайм-аут: дочерний процесс убит, задание failed/timeout', T, async () => {
  const e = await setup({ worker: { TEST_DELAY_MS: '3000', JOB_TIMEOUT_MS: '400' } });
  try {
    const { body } = await submit(e.base, CONTRACT, { windowFrames: 2 });
    const job = await waitJob(e.base, body.id, isFinal);
    assert.equal(job.state, 'failed');
    assert.equal(job.error.code, 'timeout');
    const pid = (await e.worker.waitEvent('job.started')).pid;
    assert.equal(isGone(pid), true);
  } finally {
    await e.close();
  }
});

test('штатная остановка (SIGTERM): недоделанное задание закрывается как interrupted', T, async () => {
  const e = await setup({ worker: { TEST_DELAY_MS: '5000', SHUTDOWN_GRACE_MS: '200' } });
  try {
    const { body } = await submit(e.base, CONTRACT, { windowFrames: 2 });
    await waitJob(e.base, body.id, (j) => j.state === 'running');
    const pid = (await e.worker.waitEvent('job.started')).pid;
    e.worker.child.kill('SIGTERM');
    await e.worker.exited;
    const job = await getJob(e.base, body.id);
    assert.equal(job.state, 'failed');
    assert.equal(job.error.code, 'interrupted');
    assert.equal(isGone(pid), true);
  } finally {
    await e.close();
  }
});
