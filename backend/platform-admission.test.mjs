import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createAdmissionBarrier, admissionMiddleware } = require('./platform-admission');
const { startActivityServer } = require('./platform-activity');
const id = 'a'.repeat(32), other = 'b'.repeat(32);
const quiet = () => ({ version: 1, observedAt: Date.now(), state: 'idle', active: 0, background: 0, scheduled: 0 });
const readFixture = file => JSON.parse(fs.readFileSync(file, 'utf8'));
// Install an isolated test reader before loading the gateway and browser
// modules. The production factory accepts only the host-owned directory.
const fixtureGate = `
  const moduleUnderTest = require('./backend/platform-admission');
  const gate = moduleUnderTest.platformAdmission = moduleUnderTest.createAdmissionBarrier({
    enabled: true, fenceFile: process.env.MIAOS_PLATFORM_MAINTENANCE_FILE,
    read: file => JSON.parse(require('node:fs').readFileSync(file, 'utf8')),
  });
`;
function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-admission-'));
  return { dir, file: path.join(dir, 'fence.json') };
}

test('unsupported barriers cannot be used as update permission and preserve ordinary admission', () => {
  const gate = createAdmissionBarrier();
  assert.equal(gate.supported, false);
  assert.equal(gate.acquire(id, quiet), false);
  const finish = gate.enter(); finish(); finish();
  assert.equal(gate.activeRequests(), 0);
});

test('busy, scheduled, malformed and in-flight work refuse drain without blocking that work', () => {
  const { file } = fixture(), gate = createAdmissionBarrier({ enabled: true, fenceFile: file, read: readFixture });
  assert.equal(gate.acquire(id, quiet), false, 'a missing durable host fence cannot authorize drain');
  fs.writeFileSync(file, JSON.stringify({ version: 1, id }));
  for (const state of [{ ...quiet(), state: 'busy', active: 1 }, { ...quiet(), state: 'busy', scheduled: 1 }, {}, null]) {
    assert.equal(gate.acquire(id, () => state), false);
    assert.doesNotThrow(() => gate.assertAdmission());
  }
  const finish = gate.enter();
  assert.equal(gate.acquire(id, quiet), false);
  assert.doesNotThrow(() => gate.assertAdmission());
  finish();
  assert.equal(gate.acquire(id, quiet), true);
  assert.throws(() => gate.enter(), { code: 'PLATFORM_MAINTENANCE' });
});

test('arming and the fresh snapshot are synchronous; failed observation restores the prior barrier', () => {
  const { file } = fixture(), gate = createAdmissionBarrier({ enabled: true, fenceFile: file, read: readFixture });
  fs.writeFileSync(file, JSON.stringify({ version: 1, id }));
  assert.equal(gate.acquire(id, () => {
    assert.throws(() => gate.assertAdmission(), { code: 'PLATFORM_MAINTENANCE' });
    throw new Error('unavailable');
  }), false);
  assert.doesNotThrow(() => gate.assertAdmission());
  assert.equal(gate.acquire(id, quiet), true);
  assert.equal(gate.acquire(other, quiet), false);
  assert.equal(gate.release(other), false);
  assert.throws(() => gate.assertAdmission(), { code: 'PLATFORM_MAINTENANCE' });
});

test('a durable host fence survives a runtime restart and only its owner can release after host clearance', () => {
  const { file } = fixture();
  fs.writeFileSync(file, JSON.stringify({ version: 1, id }));
  const restarted = createAdmissionBarrier({ enabled: true, fenceFile: file, read: readFixture });
  assert.throws(() => restarted.assertAdmission(), { code: 'PLATFORM_MAINTENANCE' });
  assert.equal(restarted.release(id), false);
  fs.unlinkSync(file);
  assert.equal(restarted.release(other), false);
  assert.equal(restarted.release(id), true);
  assert.doesNotThrow(() => restarted.assertAdmission());
});

test('unreadable or malformed startup fences remain blocked instead of being assumed absent', () => {
  for (const read of [() => { throw new Error('I/O failed'); }, () => ({ version: 0 }), () => ({ version: 1, id: 'invalid' })]) {
    const gate = createAdmissionBarrier({ enabled: true, fenceFile: '/absolute/fence', read });
    assert.throws(() => gate.enter(), { code: 'PLATFORM_MAINTENANCE' });
    assert.equal(gate.acquire(id, quiet), false);
    assert.equal(gate.release(id), false);
  }
});

test('only a trusted fence can drain or reopen a runtime via read-only activity snapshots', async t => {
  const { file, dir } = fixture(), gate = createAdmissionBarrier({ enabled: true, fenceFile: file, read: readFixture });
  const socketPath = path.join(dir, 'activity.sock');
  let state = quiet();
  const server = await startActivityServer({ socketPath, admission: gate, snapshot: () => state });
  t.after(() => server.close());
  const send = (route, body, method = 'POST') => new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: route, method }, res => {
      let text = ''; res.on('data', b => text += b); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    }); req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const report = () => send('/activity', undefined, 'GET');
  assert.equal((await send('/drain', { id })).status, 404);
  assert.deepEqual((await report()).body.admission, { supported: true, blocked: false, uncertain: false, id: null });
  state = { ...quiet(), state: 'busy', active: 1 };
  fs.writeFileSync(file, JSON.stringify({ version: 1, id }));
  assert.equal((await report()).body.state, 'busy');
  assert.doesNotThrow(() => gate.assertAdmission());
  state = quiet();
  const drained = await report();
  assert.equal(drained.status, 200);
  assert.deepEqual(drained.body.admission, { supported: true, blocked: true, uncertain: false, id });
  assert.equal((await send('/release', { id })).status, 404);
  assert.throws(() => gate.enter(), { code: 'PLATFORM_MAINTENANCE' });
  fs.unlinkSync(file);
  assert.equal((await report()).body.admission.blocked, false);
  assert.doesNotThrow(() => gate.assertAdmission());
  fs.writeFileSync(file, '{');
  assert.equal((await report()).status, 503);
  assert.throws(() => gate.enter(), { code: 'PLATFORM_MAINTENANCE' });
});


test('actual HTTP work finishes before drain, new requests are refused, and health remains available', async t => {
  const { file } = fixture(), gate = createAdmissionBarrier({ enabled: true, fenceFile: file, read: readFixture });
  const middleware = admissionMiddleware(gate);
  let finishRequest, started;
  const began = new Promise(resolve => { started = resolve; });
  const server = http.createServer((req, res) => middleware(req, res, () => {
    if (req.url === '/work') { finishRequest = () => res.end('finished'); started(); }
    else res.end('ready');
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const get = route => new Promise((resolve, reject) => {
    http.get({ hostname: '127.0.0.1', port: server.address().port, path: route }, res => {
      let text = ''; res.on('data', b => text += b); res.on('end', () => resolve({ status: res.statusCode, text }));
    }).on('error', reject);
  });
  const running = get('/work'); await began;
  fs.writeFileSync(file, JSON.stringify({ version: 1, id }));
  assert.equal(gate.acquire(id, quiet), false);
  assert.equal(gate.activeRequests(), 1);
  finishRequest(); assert.deepEqual(await running, { status: 200, text: 'finished' });
  assert.equal(gate.activeRequests(), 0);
  assert.equal(gate.acquire(id, quiet), true);
  assert.equal((await get('/new-work')).status, 503);
  assert.equal((await get('/healthz')).status, 200);
  assert.equal(gate.activeRequests(), 0);
});

test('actual gateway/controller/browser entrypoints share the barrier, preserving accepted work during connect', () => {
  const { file } = fixture();
  const { spawnSync } = require('node:child_process');
  const script = `
    const assert = require('node:assert/strict'), fs = require('node:fs');
    ${fixtureGate}
    const { HermesGatewayClient } = require('./backend/hermes-gateway-client');
    const { HermesRuntimeController } = require('./backend/hermes-runtime-controller');
    const { createBrowserViewer } = require('./backend/browser-viewer');
    (async () => {
      let resume, sent = 0;
      const client = new HermesGatewayClient({ WebSocketImpl: class {} });
      client.connect = () => new Promise(resolve => { resume = resolve; });
      client.socket = { readyState: 1, send() { sent++; } };
      const work = client.request('prompt.submit', {});
      fs.writeFileSync(process.env.MIAOS_PLATFORM_MAINTENANCE_FILE, JSON.stringify({version:1,id:'${id}'}));
      assert.equal(gate.activeRequests(), 1);
      assert.equal(gate.acquire('${id}', () => (${JSON.stringify(quiet())})), false);
      resume(); await new Promise(resolve => setImmediate(resolve));
      assert.equal(sent, 1);
      assert.equal(gate.acquire('${id}', () => (${JSON.stringify(quiet())})), false);
      const pending = [...client.pending.values()][0];
      client.pending.clear(); pending.resolve({result: {ok:true}});
      assert.deepEqual(await work, {ok:true});
      assert.equal(gate.activeRequests(), 0);
      assert.equal(gate.acquire('${id}', () => (${JSON.stringify(quiet())})), true);
      await assert.rejects(client.request('prompt.submit', {}), { code:'PLATFORM_MAINTENANCE' });
      assert.equal(sent, 1);
      let created = 0, tokenReads = 0;
      const controller = new HermesRuntimeController(() => { created++; return {}; });
      await assert.rejects(controller.get(), { code: 'PLATFORM_MAINTENANCE' });
      await assert.rejects(controller.enqueue(() => { created++; }), { code: 'PLATFORM_MAINTENANCE' });
      assert.equal(created, 0); assert.equal(controller.pendingOperations, 0);
      const viewer = createBrowserViewer({ socketPath: '/unused', tokenPath: '/unused', viewerToken: 'synthetic', readFile() { tokenReads++; throw new Error('should not read'); } });
      await assert.rejects(viewer.call('input', {}), { code: 'PLATFORM_MAINTENANCE' });
      assert.equal(tokenReads, 0);
    })().catch(error => { console.error(error); process.exitCode=1; });
  `;
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: path.resolve(import.meta.dirname, '..'), encoding: 'utf8', timeout: 10_000,
    env: { ...process.env, MIAOS_PLATFORM_ACTIVITY_SOCKET: path.join(path.dirname(file), 'report.sock'), MIAOS_PLATFORM_MAINTENANCE_FILE: file },
  });
  assert.equal(result.status, 0, result.stderr);
});


test('a disconnected HTTP caller cannot clear work still running in its handler', async t => {
  const { file } = fixture(), gate = createAdmissionBarrier({ enabled: true, fenceFile: file, read: readFixture });
  const middleware = admissionMiddleware(gate);
  let started, closed, finishHandler;
  const began = new Promise(resolve => { started = resolve; });
  const disconnected = new Promise(resolve => { closed = resolve; });
  let running = false;
  const server = http.createServer((req, res) => middleware(req, res, () => {
    running = true;
    finishHandler = () => { running = false; res.end('done'); };
    res.once('close', closed); started();
  }));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const request = http.get({ hostname: '127.0.0.1', port: server.address().port, path: '/work' });
  request.on('error', () => {});
  await began; request.destroy(); await disconnected;
  fs.writeFileSync(file, JSON.stringify({ version: 1, id }));
  assert.equal(running, true);
  assert.equal(gate.activeRequests(), 1);
  assert.equal(gate.acquire(id, quiet), false);
  finishHandler();
  // A transport response after disconnect is not confirmation of handler
  // completion. Keep an explicit unknown hold until lifecycle reconciliation.
  assert.equal(gate.acquire(id, quiet), false);
});

test('fenced startup runs safety prerequisites before any gateway can start, and failures remain blocking', () => {
  const { file } = fixture();
  fs.writeFileSync(file, JSON.stringify({ version: 1, id }));
  const { spawnSync } = require('node:child_process');
  const script = `
    const assert=require('node:assert/strict'),fs=require('node:fs');
    ${fixtureGate}
    const {HermesRuntimeController}=require('./backend/hermes-runtime-controller');
    (async()=>{
      let prepared=0,created=0;
      const good=new HermesRuntimeController(()=>{created++; return {};});
      const bad=new HermesRuntimeController(()=>{throw new Error('must not start');});
      const cronPath=require.resolve('./backend/cron-sync');
      require.cache[cronPath]={exports:{
        hasActiveMiaJobs(){return true;},
        async prepareScheduledRuns(){if(prepared) throw new Error('failed preparation');prepared++;},
      }};
      const unexpected=()=>{throw new Error('unreviewed callback ran');};
      await assert.rejects(good.enqueuePrerequisite(unexpected),{code:'PLATFORM_MAINTENANCE'});
      await assert.rejects(good.enqueue(unexpected),{code:'PLATFORM_MAINTENANCE'});
      await assert.rejects(good.prepareScheduledRunsAtStartup(unexpected),/takes no arguments/);
      await good.prepareScheduledRunsAtStartup();
      await assert.rejects(good.prepareScheduledRunsAtStartup(),/already queued/);
      await assert.rejects(bad.prepareScheduledRunsAtStartup(), /safety prerequisites failed/);
      assert.equal(prepared,1);
      await assert.rejects(good.get(),{code:'PLATFORM_MAINTENANCE'});
      assert.equal(created,0);
      fs.unlinkSync(process.env.MIAOS_PLATFORM_MAINTENANCE_FILE);
      assert.equal(gate.release('${id}'),true);
      await good.get(); assert.equal(created,1);
      await assert.rejects(bad.get(),/safety prerequisites failed/);
    })().catch(error=>{console.error(error);process.exitCode=1;});
  `;
  const result=spawnSync(process.execPath,['-e',script],{
    cwd:path.resolve(import.meta.dirname,'..'),encoding:'utf8',timeout:10_000,
    env:{...process.env,MIAOS_PLATFORM_ACTIVITY_SOCKET:path.join(path.dirname(file),'report.sock'),MIAOS_PLATFORM_MAINTENANCE_FILE:file},
  });
  assert.equal(result.status,0,result.stderr);
});

for (const kind of ['gateway', 'browser']) test(`${kind} transport timeout cannot declare remote work finished`, () => {
  const { file } = fixture();
  const { spawnSync } = require('node:child_process');
  const script = `
    const assert=require('node:assert/strict'),fs=require('node:fs'),{EventEmitter}=require('node:events');
    ${fixtureGate}
    (async()=>{
      if ('${kind}' === 'gateway') {
        const {HermesGatewayClient}=require('./backend/hermes-gateway-client');
        const client=new HermesGatewayClient({WebSocketImpl:class {}});
        client.connect=async()=>{};
        client.socket={readyState:1,send(){}};
        await assert.rejects(client.request('session.compress',{},10),/timed out/);
        assert.equal(client.pending.size,0,'local transport has settled, remote completion unknown');
      } else {
        const {createBrowserViewer}=require('./backend/browser-viewer');
        const connect=()=>{
          const socket=new EventEmitter(); socket.destroy=()=>{}; socket.write=()=>{};
          setImmediate(()=>socket.emit('connect')); return socket;
        };
        const viewer=createBrowserViewer({socketPath:'/unused',tokenPath:'/unused',viewerToken:'synthetic',readFile:()=> 'synthetic',connect});
        await assert.rejects(viewer.call('navigate',{},10),{status:504});
      }
      assert.equal(gate.activeRequests(),1);
      fs.writeFileSync(process.env.MIAOS_PLATFORM_MAINTENANCE_FILE,JSON.stringify({version:1,id:'${id}'}));
      assert.equal(gate.acquire('${id}',()=>(${JSON.stringify(quiet())})),false);
      assert.doesNotThrow(()=>gate.assertAdmission(),'uncertainty holds maintenance, not further legitimate work');
    })().catch(error=>{console.error(error);process.exitCode=1;});
  `;
  const result=spawnSync(process.execPath,['-e',script],{
    cwd:path.resolve(import.meta.dirname,'..'),encoding:'utf8',timeout:10_000,
    env:{...process.env,MIAOS_PLATFORM_ACTIVITY_SOCKET:path.join(path.dirname(file),'report.sock'),MIAOS_PLATFORM_MAINTENANCE_FILE:file},
  });
  assert.equal(result.status,0,result.stderr);
});

test('runtime clients cannot control admission even when the durable fence is present', async t => {
  const { file, dir } = fixture(), socketPath = path.join(dir, 'probe.sock');
  const gate = createAdmissionBarrier({ enabled: true, fenceFile: file, read: f => JSON.parse(fs.readFileSync(f, 'utf8')) });
  const server = await startActivityServer({ socketPath, admission: gate, snapshot: quiet });
  t.after(() => server.close());
  fs.writeFileSync(file, JSON.stringify({ version: 1, id }));
  for (const route of ['/drain', '/release']) {
    const status = await new Promise((resolve, reject) => {
      http.request({ socketPath, method: 'POST', path: route }, res => {
        res.resume(); resolve(res.statusCode);
      }).on('error', reject).end(JSON.stringify({ id }));
    });
    assert.equal(status, 404);
  }
});

test('unsupported, missing and untrusted host fences never make an activity socket ready', async t => {
  const { dir, file } = fixture();
  for (const [n, fenceFile] of ['', 'relative', file, path.join(dir, 'absent', 'maintenance.json')].entries()) {
    const socketPath = path.join(dir, n + '.sock');
    const gate = createAdmissionBarrier({ enabled: true, fenceFile });
    const server = await startActivityServer({ socketPath, snapshot: quiet, admission: gate });
    t.after(() => server.close());
    const result = await new Promise((resolve, reject) => {
      http.get({ socketPath, path: '/activity' }, res => {
        let body = '';
        res.on('data', c => body += c);
        res.on('end', () => resolve([res.statusCode, JSON.parse(body).state]));
      }).on('error', reject);
    });
    assert.deepEqual(result, [503, 'unknown']);
  }
});

test('delegation protects a claimed job and refuses further claims until the host reopens', async () => {
  const { createDelegationWorker } = require('./delegation-worker');
  const { file } = fixture();
  const gate = createAdmissionBarrier({ enabled: true, fenceFile: file, read: readFixture });
  let claims = 0, release, start;
  const executing = new Promise(resolve => { start = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  const worker = createDelegationWorker({
    admission: gate,
    transport: async route => {
      if (route === 'claim') { claims++; return { job: {} }; }
    },
    executor: { catalog: async () => ({}), execute: async () => { start(); await hold; return {}; } },
  });
  const work = worker.tick();
  await executing;
  fs.writeFileSync(file, JSON.stringify({ version: 1, id }));
  assert.equal(gate.activeRequests(), 1);
  assert.equal(gate.observe(quiet), null);
  release(); await work;
  assert.equal(gate.observe(quiet).state, 'idle');
  await worker.tick(); assert.equal(claims, 1);
  fs.unlinkSync(file);
  gate.observe(quiet);
  await worker.tick(); assert.equal(claims, 2);
});

test('only the root-owned, read-only supervisor directory and a regular bounded file can attest admission', async () => {
  const { runInNewContext } = await import('node:vm');
  const src = fs.readFileSync(new URL('./platform-admission.js', import.meta.url), 'utf8');
  const dir = '/etc/mia-platform/control';
  const fenceFile = dir + '/maintenance.json';
  function boot({ mode = 'ro', parent = 0, uid = 0, writable = false, missing = false, link = false, size = 50 } = {}) {
    const module = { exports: {} };
    let ino = 1;
    const fixtureFs = {
      constants: fs.constants,
      lstatSync: () => ({ isDirectory: () => true, mode: 0o755, uid: parent, dev: 1, ino }),
      readFileSync: file => file === '/proc/self/mountinfo'
        ? '17 1 8:0 / ' + dir + ' ' + mode + ',nosuid - ext4 /dev/fixture rw'
        : JSON.stringify({ version: 1, id }),
      openSync(file, flags) {
        assert.equal(file, fenceFile);
        if (missing) throw Object.assign(Error(), { code: 'ENOENT' });
        if (link && (flags & fs.constants.O_NOFOLLOW)) throw Object.assign(Error(), { code: 'ELOOP' });
        return 4;
      },
      fstatSync: () => ({ isFile: () => true, uid, nlink: 1, mode: writable ? 0o666 : 0o644, size }),
      closeSync() {},
    };
    runInNewContext(src, {
      require: name => name === 'node:fs' ? fixtureFs : require(name),
      module, process: { platform: 'linux', env: {} },
    });
    return { gate: module.exports.createAdmissionBarrier({ enabled: true, fenceFile }), remount: () => ino++ };
  }
  const valid = boot();
  assert.equal(valid.gate.status().id, id);
  assert.throws(() => valid.gate.enter(), { code: 'PLATFORM_MAINTENANCE' });
  const open = boot({ missing: true });
  assert.equal(open.gate.observe(quiet).state, 'idle');
  open.remount();
  assert.equal(open.gate.observe(quiet), null);
  for (const bad of [{ parent: 1000 }, { mode: 'rw' }, { uid: 1000 }, { writable: true }, { link: true }, { size: 4097 }]) {
    assert.equal(boot(bad).gate.observe(quiet), null);
  }
});
