import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const LAB = join(ROOT, 'tools/lab.mjs');

function runLab(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [LAB, ...args], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`lab.mjs ${args.join(' ')} завершился с кодом ${code}: ${stderr}\n${stdout}`));
    });
  });
}

test('lab.mjs --append сохраняет ID серии, watch измеряет один снимок списка', { timeout: 20000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'filelab-lab-test-'));
  let nextId = 0;
  let listRequests = 0;
  let detailRequests = 0;
  const jobs = new Map();
  const server = createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (req.method === 'POST' && req.url === '/api/jobs') {
      for await (const _chunk of req) { /* дочитываем multipart-тело */ }
      const id = `lab-test-${++nextId}`;
      jobs.set(id, {
        id, state: 'queued', createdAt: new Date().toISOString(),
        startedAt: null, finishedAt: null, error: null, results: [],
      });
      send(202, { id, state: 'queued' });
      return;
    }

    if (req.method === 'GET' && req.url === '/api/jobs') {
      listRequests++;
      const state = listRequests === 1 ? 'running' : 'succeeded';
      for (const job of jobs.values()) {
        job.state = state;
        if (state === 'running') job.startedAt ??= new Date().toISOString();
        else job.finishedAt ??= new Date().toISOString();
      }
      send(200, { jobs: [...jobs.values()] });
      return;
    }

    const match = req.url.match(/^\/api\/jobs\/([^/]+)$/);
    if (req.method === 'GET' && match) {
      detailRequests++;
      const job = jobs.get(match[1]);
      send(job ? 200 : 404, job ?? { error: 'missing' });
      return;
    }

    send(404, { error: 'no route' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, BASE: base, TMPDIR: tmp };

  try {
    await runLab(['submit', '--window', '1'], env);
    await runLab(['submit', '--append', '--window', '3'], env);

    const ids = (await runLab(['last'], env)).split('\n');
    assert.deepEqual(ids, ['lab-test-1', 'lab-test-2']);

    const output = await runLab(['watch'], env);
    assert.match(output, /Одновременно running \(максимум по снимкам GET \/api\/jobs\): 2/);
    assert.equal(listRequests, 2, 'watch должен делать один GET /api/jobs на каждый снимок');
    assert.equal(detailRequests, 2, 'после завершения report запрашивает каждое задание отдельно');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(tmp, { recursive: true, force: true });
  }
});


test('watch сразу отклоняет буквальные ID-подсказки из документации', { timeout: 5000 }, async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'filelab-lab-invalid-id-'));
  const env = { ...process.env, TMPDIR: tmp, BASE: 'http://127.0.0.1:1' };
  try {
    await assert.rejects(
      runLab(['watch', 'ID_ПЕРВОГО', 'ID_ВТОРОГО'], env),
      /некорректный ID.*ID_ПЕРВОГО.*ID_ВТОРОГО/s,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
