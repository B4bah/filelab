#!/usr/bin/env node
// Помощник для испытаний. Использование:
//   node tools/lab.mjs submit [--append] [--count N] [--window W] [--file f.wav] [--bad] [--params '<сырой JSON>']
//   node tools/lab.mjs watch [id ...]     следит за заданиями (без аргументов: за последними отправленными)
//   node tools/lab.mjs show [id]          одно задание целиком
//   node tools/lab.mjs list               последние задания одной строкой
//   node tools/lab.mjs last               номера последних отправленных заданий (для ID=$(...))
//   node tools/lab.mjs report [id ...|--all]   таблица в Markdown для отчёта
// Адрес сервера: --base URL или переменная BASE (по умолчанию http://127.0.0.1, то есть через Nginx).
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeWav } from './make-wav.mjs';

const argv = process.argv.slice(2);
const cmd = argv.shift();
const opts = {};
const rest = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) rest.push(a);
  else if (['bad', 'all', 'append'].includes(a.slice(2))) opts[a.slice(2)] = true;
  else opts[a.slice(2)] = argv[++i];
}
const BASE = (opts.base ?? process.env.BASE ?? 'http://127.0.0.1').replace(/\/$/, '');
const LAST = join(tmpdir(), 'filelab-lab-last.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const short = (id) => id.slice(0, 8);
const hms = () => new Date().toISOString().slice(11, 23);
const sec = (a, b) => (a && b ? ((Date.parse(b) - Date.parse(a)) / 1000).toFixed(2) : '—');

async function getJson(path) {
  const res = await fetch(BASE + path);
  return { status: res.status, body: await res.json().catch(() => null) };
}
const lastIds = () => (existsSync(LAST) ? JSON.parse(readFileSync(LAST, 'utf8')) : []);
const pickIds = () => (rest.length ? rest : lastIds());

// ---------- submit ----------
async function submit() {
  const count = Number(opts.count ?? 1);
  let wav;
  if (opts.bad) wav = Buffer.from('это не wav-файл');
  else if (opts.file) wav = readFileSync(opts.file);
  else wav = makeWav(Array.from({ length: 80000 }, (_, i) => Math.round(12000 * Math.sin((2 * Math.PI * 440 * i) / 8000) * Math.exp(-i / 60000))));
  const windowRaw = opts.window ?? '80';
  const params = opts.params ?? JSON.stringify({ windowFrames: Number.isNaN(Number(windowRaw)) ? windowRaw : Number(windowRaw) });

  const ids = [];
  for (let i = 0; i < count; i++) {
    const fd = new FormData();
    fd.append('files', new Blob([wav]), opts.bad ? 'мусор.wav' : 'проба.wav');
    fd.append('params', params);
    const res = await fetch(`${BASE}/api/jobs`, { method: 'POST', body: fd });
    const body = await res.json().catch(() => null);
    if (res.status === 202) {
      ids.push(body.id);
      console.log(`${hms()}  ${res.status}  ${body.id}  ${body.state}`);
    } else {
      console.log(`${hms()}  ${res.status}  ${JSON.stringify(body)}`);
    }
  }
  if (ids.length) writeFileSync(LAST, JSON.stringify(opts.append ? [...lastIds(), ...ids] : ids));
}

// ---------- watch ----------
async function watch() {
  const ids = pickIds();
  if (!ids.length) return console.log('нет заданий: передай номера или сначала сделай submit');

  // Не допускаем буквальные подсказки из документации вроде ID_ПЕРВОГО.
  // Такой ввод раньше заставлял watch молча ждать до пяти минут.
  const invalidIds = ids.filter((id) => typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id));
  if (invalidIds.length) {
    throw new Error(`watch: некорректный ID: ${invalidIds.join(', ')}. Передай реальные ID из вывода submit или s10-submit.txt.`);
  }

  const prev = new Map();
  const final = new Set();
  let maxRunning = 0;
  let apiDown = false;
  let missingSnapshots = 0;
  const end = Date.now() + 5 * 60_000;
  while (final.size < ids.length && Date.now() < end) {
    let snapshot;
    try {
      // Все состояния получаем одним HTTP-запросом и одним SQL-снимком.
      // Последовательные GET /api/jobs/:id нельзя складывать: между ними состояние меняется.
      const response = await fetch(`${BASE}/api/jobs`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      snapshot = await response.json();
      if (apiDown) { console.log(`${hms()}  API снова отвечает`); apiDown = false; }
    } catch {
      if (!apiDown) { console.log(`${hms()}  API недоступен (жду)`); apiDown = true; }
      await sleep(150);
      continue;
    }

    const byId = new Map((snapshot.jobs ?? []).map((job) => [job.id, job]));
    const missingIds = ids.filter((id) => !byId.has(id));
    if (missingIds.length) {
      missingSnapshots++;
      if (missingSnapshots >= 3) {
        throw new Error(`watch: ID не найдены среди последних ${snapshot.jobs?.length ?? 0} заданий: ${missingIds.join(', ')}. Проверь ID из s10-submit.txt.`);
      }
    } else {
      missingSnapshots = 0;
    }

    const running = ids.filter((id) => byId.get(id)?.state === 'running').length;
    maxRunning = Math.max(maxRunning, running);

    for (const id of ids) {
      const job = byId.get(id);
      if (!job?.state) continue;
      if (prev.get(id) !== job.state) {
        console.log(`${hms()}  ${short(id)}  ${prev.get(id) ?? '·'} → ${job.state}${job.error ? `  (${job.error.code})` : ''}`);
        prev.set(id, job.state);
      }
      if (job.state === 'succeeded' || job.state === 'failed') final.add(id);
    }
    await sleep(150);
  }
  if (final.size < ids.length) {
    const pending = ids.filter((id) => !final.has(id));
    throw new Error(`watch: истекло 5 минут ожидания конечного состояния: ${pending.join(', ')}.`);
  }
  console.log(`\nОдновременно running (максимум по снимкам GET /api/jobs): ${maxRunning}\n`);
  await report(ids);
}

// ---------- show / list / report ----------
async function show() {
  const id = rest[0] ?? lastIds().at(-1);
  console.log(JSON.stringify((await getJson(`/api/jobs/${id}`)).body, null, 2));
}

async function list() {
  const { body } = await getJson('/api/jobs');
  for (const j of [...body.jobs].reverse()) {
    console.log(`${short(j.id)}  ${j.state.padEnd(9)}  ${j.createdAt}  ${j.error ? j.error.code : ''}`);
  }
  const running = body.jobs.filter((j) => j.state === 'running').length;
  console.log(`\nвсего показано: ${body.jobs.length}, running сейчас: ${running}`);
}

async function report(idsArg) {
  let jobs;
  if (opts.all) jobs = [...(await getJson('/api/jobs')).body.jobs].reverse();
  else jobs = (await Promise.all((idsArg ?? pickIds()).map(async (id) => (await getJson(`/api/jobs/${id}`)).body))).filter(Boolean);
  console.log('| id | состояние | принято (createdAt) | начато (startedAt) | закончено (finishedAt) | ожидание, с | обработка, с | ошибка |');
  console.log('|---|---|---|---|---|---|---|---|');
  for (const j of jobs) {
    console.log(`| ${j.id} | ${j.state} | ${j.createdAt} | ${j.startedAt ?? '—'} | ${j.finishedAt ?? '—'} | ${sec(j.createdAt, j.startedAt)} | ${sec(j.startedAt, j.finishedAt)} | ${j.error ? `${j.error.code}` : '—'} |`);
  }
}

const commands = { submit, watch, show, list, last: () => console.log(lastIds().join('\n')), report: () => report() };
if (!commands[cmd]) {
  console.error('Команды: submit | watch | show | list | last | report   (см. комментарий в начале файла)');
  process.exit(64);
}
await commands[cmd]();
