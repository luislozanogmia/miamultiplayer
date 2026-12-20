import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, mkdirSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { chmodSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { workloadSnapshot, startActivityServer } = require('./platform-activity');
const { HermesRuntimeController } = require('./hermes-runtime-controller');
const { createAdmissionBarrier } = require('./platform-admission');
const openGate = () => createAdmissionBarrier({ enabled: true, fenceFile: '/fixture/control',
  read() { throw Object.assign(Error('no fence'), { code: 'ENOENT' }); } });
const sets = ['operations', 'turns', 'pending', 'unsolicitedTurns', 'interruptObservers'];
function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'mia-platform-work-'));
  let creates = 0;
  const runtime = new HermesRuntimeController(() => { creates++; return Object.fromEntries([...sets, 'idleCompactions'].map(name => [name, new Map()])); });
  const snapshot = () => workloadSnapshot({ runtime, home, now: () => 12345, pidAlive: pid => pid === 42 });
  return { home, runtime, snapshot, creates: () => creates };
}

test('an idle snapshot does not start an agent or expose paths, credentials or session ids', () => {
  const f = fixture();
  assert.deepEqual(f.snapshot(), { version: 1, observedAt: 12345, state: 'idle', active: 0, background: 0, scheduled: 0 });
  assert.equal(f.creates(), 0);
  assert.equal(JSON.stringify(f.snapshot()).includes(f.home), false);
});

test('each real gateway collection protects network-waiting work until it settles', async () => {
  const f = fixture(), client = await f.runtime.get();
  for (const name of sets) {
    client[name].set('private-session', { prompt: 'private', secret: 'not-for-report' });
    const report = f.snapshot();
    assert.equal(report.state, 'busy', name);
    assert.equal(report.active, 1);
    assert.doesNotMatch(JSON.stringify(report), /private|not-for-report/);
    client[name].clear();
    assert.equal(f.snapshot().state, 'idle', name);
  }
});

test('a real gateway compaction timer and its network wait both keep the runtime awake', async () => {
  const { HermesGatewayClient } = require('./hermes-gateway-client');
  const f = fixture();
  const client = new HermesGatewayClient({ WebSocketImpl: class {}, idleCompactQuietMs: 60_000 });
  f.runtime.current = client;
  client.idleCompactionDue = () => true;
  let finish;
  client.request = () => new Promise(resolve => { finish = resolve; });
  client.scheduleIdleCompaction({ sessionId: 'private-live', storedSessionId: 'private-stored' });
  const entry = client.idleCompactions.get('private-stored');
  try {
    assert.equal(f.snapshot().state, 'busy', 'timer waiting for a quiet chat is scheduled work');
    assert.equal(f.snapshot().scheduled, 1);
    clearTimeout(entry.timer);
    client.startIdleCompaction('private-stored', entry);
    assert.equal(f.snapshot().state, 'busy', 'a waiting compression request is still work');
    finish(); await entry.running;
    assert.equal(f.snapshot().state, 'idle');
  } finally { clearTimeout(entry.timer); }
});

test('pending controller transitions protect work before a gateway exists, including rejected transitions', async () => {
  const f = fixture();
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const transition = f.runtime.enqueue(() => wait);
  assert.equal(f.snapshot().state, 'busy');
  release(); await transition;
  assert.equal(f.snapshot().state, 'idle');
  await assert.rejects(f.runtime.enqueue(() => { throw new Error('failed'); }));
  assert.equal(f.runtime.pendingOperations, 0);
});

test('a future enabled automation protects the whole VM, even with no active gateway', () => {
  const f = fixture();
  mkdirSync(join(f.home, 'profiles', 'bot', 'cron'), { recursive: true });
  const file = join(f.home, 'profiles', 'bot', 'cron', 'jobs.json');
  writeFileSync(file, JSON.stringify({ jobs: [{ enabled: true, next_run_at: '2099-01-01T00:00:00Z', prompt: 'private' }] }));
  assert.equal(f.snapshot().state, 'busy'); assert.equal(f.snapshot().scheduled, 1);
  writeFileSync(file, JSON.stringify({ jobs: [{ enabled: false }, { state: 'paused' }] }));
  assert.equal(f.snapshot().state, 'idle');
});

test('live background commands in any profile protect sleep; dead commands do not', () => {
  const f = fixture();
  mkdirSync(join(f.home, 'profiles', 'bot'), { recursive: true });
  const file = join(f.home, 'profiles', 'bot', 'processes.json');
  writeFileSync(file, JSON.stringify({ commands: [{ pid: 42, command: 'private' }, { pid: 43 }] }));
  assert.equal(f.snapshot().background, 1);
  writeFileSync(file, JSON.stringify([{ pid: 43 }]));
  assert.equal(f.snapshot().state, 'idle');
});

test('malformed registries, missing homes, external gateways and missing collection support fail closed', async () => {
  const f = fixture();
  writeFileSync(join(f.home, 'processes.json'), '{broken');
  assert.deepEqual(f.snapshot(), { version: 1, observedAt: 12345, state: 'unknown' });
  assert.equal(workloadSnapshot({ runtime: f.runtime, home: '/not/a/real/home' }).state, 'unknown');
  const g = fixture(), client = await g.runtime.get();
  client.externalGateway = true;
  assert.equal(g.snapshot().state, 'unknown');
  client.externalGateway = false; delete client.pending;
  assert.equal(g.snapshot().state, 'unknown');
});

test('the caller can include queued work and unreadable queues fail closed', () => {
  const f = fixture();
  assert.equal(workloadSnapshot({ runtime: f.runtime, home: f.home, extraBusy: () => 2 }).active, 2);
  assert.equal(workloadSnapshot({ runtime: f.runtime, home: f.home, extraBusy: () => { throw new Error('private database failure'); } }).state, 'unknown');
});

const request = (socketPath, path = '/activity', method = 'GET') => new Promise((resolve, reject) => {
  const req = http.request({ socketPath, path, method }, response => {
    const chunks = []; response.on('data', x => chunks.push(x));
    response.on('end', () => resolve({ status: response.statusCode, cache: response.headers['cache-control'], body: JSON.parse(Buffer.concat(chunks)) }));
  }); req.on('error', reject); req.end();
});

test('actual Unix socket serves only the read-only report, privately and without caching', async t => {
  const f = fixture(), socketPath = join(f.home, 'activity.sock');
  const server = await startActivityServer({ socketPath, admission: openGate(), snapshot: f.snapshot });
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  assert.deepEqual(await request(socketPath), { status: 200, cache: 'no-store', body: { ...f.snapshot(), admission: openGate().status() } });
  assert.equal((await request(socketPath, '/activity', 'POST')).status, 404);
  assert.equal((await request(socketPath, '/credentials')).status, 404);
  await assert.rejects(startActivityServer({ socketPath, admission: openGate(), snapshot: f.snapshot }));
  assert.equal((await request(socketPath)).status, 200, 'conflicting listener never overwrites the live socket');
});

test('a reporting failure returns503 rather than a false idle signal', async t => {
  const f = fixture(), socketPath = join(f.home, 'activity.sock');
  const server = await startActivityServer({ socketPath, admission: openGate(), snapshot: () => { throw new Error('private'); } });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await request(socketPath);
  assert.equal(response.status, 503); assert.equal(response.body.state, 'unknown');
  assert.doesNotMatch(JSON.stringify(response), /private/);
});


test('a public socket parent is rejected before binding', async () => {
  const f = fixture(); chmodSync(f.home, 0o755);
  await assert.rejects(startActivityServer({ socketPath: join(f.home, 'activity.sock'), snapshot: f.snapshot }), /private/);
});

test('a crashed supervisor socket is recovered, while a normal file is never overwritten', async t => {
  const f = fixture(), socketPath = join(f.home, 'activity.sock');
  const child = spawn(process.execPath, ['-e', `require('node:net').createServer().listen(process.argv[1],()=>console.log('ready'))`, socketPath]);
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
  const exited = new Promise(resolve => child.once('exit', resolve));
  child.kill('SIGKILL'); await exited;
  const server = await startActivityServer({ socketPath, admission: openGate(), snapshot: f.snapshot });
  assert.equal((await request(socketPath)).body.state, 'idle');
  await new Promise(resolve => server.close(resolve));
  writeFileSync(socketPath, 'keep me');
  await assert.rejects(startActivityServer({ socketPath, admission: openGate(), snapshot: f.snapshot }), /conflict/);
});
