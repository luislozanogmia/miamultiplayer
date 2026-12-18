import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dispatch from './member-dispatch.js';

const job = { id: 'one', enabled: true },
  bot = { id: 'bot', automations: [job] };
const grant = { status: 'valid', apps: [{ socket: '/example', server: 't_notes', wake: true }] };
const worker = { bot, automation: job, socket: '/example', server: 't_notes' };
test('only one enabled worker with an isolated, current wake grant can listen', () => {
  assert.equal(dispatch.validSelection(['@wake:demo', 'personal']), false);
  assert.equal(dispatch.validSelection(['@team:demo', 'personal']), true);
  assert.deepEqual(
    dispatch.approvedWorkers([bot], () => grant),
    [worker],
  );
  for (const g of [
    { ...grant, status: 'stale' },
    { ...grant, apps: [{}] },
    { ...grant, apps: [...grant.apps, {}] },
  ])
    assert.deepEqual(
      dispatch.approvedWorkers([bot], () => g),
      [],
    );
  for (const bots of [
    [bot, bot],
    [{ ...bot, status: 'draft' }],
    [{ ...bot, automations: [{ ...job, enabled: false }] }],
  ])
    assert.deepEqual(
      dispatch.approvedWorkers(bots, () => grant),
      [],
    );
});
test('no trigger after revocation, only one outstanding wait, rate limited on success', async () => {
  let yes,
    workers = [worker],
    time = 0,
    calls = 0;
  const runs = [];
  const d = dispatch.dispatcher({
    current: () => workers,
    now: () => time,
    listen: () =>
      new Promise((resolve) => {
        calls++;
        yes = resolve;
      }),
    run: (...args) => runs.push(args),
  });
  d.tick();
  d.tick();
  assert.equal(calls, 1);
  workers = [];
  yes(true);
  await flush();
  assert.equal(runs.length, 0);
  workers = [worker];
  d.tick();
  yes(true);
  await flush();
  assert.deepEqual(runs, [[bot, job.id, { wakeServer: 't_notes' }]]);
  d.tick();
  assert.equal(calls, 2);
  time += 60000;
  d.tick();
  yes(false);
  await flush();
  assert.equal(calls, 3);
  assert.equal(runs.length, 1);
  d.close();
});
test('only a valid ready signal can request the preapproved job', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wake-')),
    socket = path.join(dir, 'demo.sock');
  let answer = { ready: true, command: 'ignored' };
  const server = http.createServer(async (req, res) => {
    let data = '';
    for await (const chunk of req) data += chunk;
    assert.deepEqual(JSON.parse(data).params, { name: 'mia_wait_for_tasks', arguments: {} });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { structuredContent: answer } }));
  });
  await new Promise((resolve) => server.listen(socket, resolve));
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const choices = dispatch.choices([{ id: 'demo', socket }]);
  assert.deepEqual(
    choices.map((a) => a.id),
    ['@team:demo', '@wake:demo'],
  );
  assert.equal(choices[1].server, 't_demo');
  assert.equal(await dispatch.wait(socket), true);
  answer = { ready: 'true' };
  await assert.rejects(dispatch.wait(socket));
  answer = { ready: true, text: 'a'.repeat(5000) };
  await assert.rejects(dispatch.wait(socket));
});
