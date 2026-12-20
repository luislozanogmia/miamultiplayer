'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createServer } = require('./server.cjs');
const { Lab } = require('../runner/runner.cjs');
const { discover } = require('../registry/manifest.cjs');
const ROOT = path.resolve(__dirname, '../..');
function temporary(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-lab-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
async function fixture(t) {
  const stateDir = temporary(t);
  const { server, lab, token } = createServer({ root: ROOT, stateDir });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  const authorized = (url, init) => fetch(url, {
    ...init, headers: { ...init?.headers, Authorization: 'Bearer ' + token },
  });
  return { lab, token, fetch: authorized, url: 'http://127.0.0.1:' + server.address().port };
}
test('manifest discovers exact existing files and blocks privileged actions', (t) => {
  const suites = discover({ root: ROOT, sdkRoot: temporary(t) });
  assert.equal(suites.find((s) => s.id === 'sdk-cli').runnable, false);
  assert.ok(
    suites.find((s) => s.id === 'browser-contracts').files.every((f) => fs.existsSync(path.join(ROOT, f))),
  );
  for (const id of ['shared-services', 'voice-experience', 'machine-lifecycle', 'linux-release'])
    assert.equal(suites.find((s) => s.id === id).runnable, false);
  const lab = new Lab({ root: ROOT, stateDir: temporary(t) });
  assert.throws(() => lab.enqueue(['browser-contracts', 'linux-release']), /separate approved release/);
  assert.equal(lab.runs().length, 0);
  assert.throws(() => lab.enqueue(['browser-contracts', 'browser-contracts']), /unique/);
  assert.throws(() => lab.enqueue([';touch /tmp/never']), /Unknown suite/);
});
test('HTTP serves only public assets and rejects cross-origin execution and arbitrary files', async (t) => {
  const { url, fetch } = await fixture(t);
  const state = await fetch(url + '/api/lab/state');
  assert.equal(state.status, 200);
  const body = await state.json();
  assert.ok(body.revision);
  assert.ok(body.suites.length > 10);
  assert.deepEqual(body.runs, []);
  assert.ok(body.suites.every((s) => !('command' in s) && !('base' in s)));
  assert.equal((await fetch(url + '/server.cjs')).status, 404);
  assert.equal(
    (await fetch(url + '/api/lab/state', { headers: { Origin: 'https://example.test' } })).status,
    403,
  );
  const hostStatus = await new Promise((resolve) => {
    require('node:http').get(url + '/api/lab/state', { headers: { Host: 'attacker.test' } }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
  });
  assert.equal(hostStatus, 403);
  assert.equal((await fetch(url + '/api/lab/run', { method: 'POST', body: '{}' })).status, 415);
  assert.equal(
    (
      await fetch(url + '/api/lab/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{',
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await fetch(url + '/api/lab/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ suiteIds: ['linux-release'], command: 'echo nope' }),
      })
    ).status,
    400,
  );
  const asset = await fetch(url + '/lanes.js');
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get('content-security-policy'), /script-src 'self'/);
});
test('HTTP run, live state, serialization, output and restart history use the actual test runner', async (t) => {
  const { lab, url, fetch } = await fixture(t);
  const response = await fetch(url + '/api/lab/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ suiteIds: ['browser-contracts'] }),
  });
  assert.equal(response.status, 202);
  const { runs } = await response.json();
  assert.equal(runs.length, 1);
  assert.ok(['queued', 'running'].includes(runs[0].status));
  assert.throws(() => lab.enqueue(['browser-contracts']), /already running/);
  await lab.pending;
  const record = await (await fetch(url + '/api/lab/runs/' + runs[0].id)).json();
  assert.equal(record.status, 'passed', record.output);
  assert.ok(record.passed > 0);
  assert.equal(record.tests, record.passed);
  assert.ok(record.sourceRevision.revision);
  assert.equal(record.failed, 0);
  assert.ok(record.finishedAt);
  assert.ok(record.revision);
  assert.ok(record.output.includes('pass'));
  assert.ok(!('processId' in record));
  const reloaded = new Lab({ root: ROOT, stateDir: lab.stateDir });
  assert.equal(reloaded.state().runs[0].id, record.id);
  assert.equal(reloaded.state().suites.find((s) => s.id === 'browser-contracts').status, 'passed');
});
test('missing evidence is reported as missing instead of a fabricated pass', async (t) => {
  const { url, fetch } = await fixture(t);
  // Pane data is absent unless the operator explicitly supplies it.
  if (!process.env.MIA_LAB_PANES) assert.equal((await fetch(url + '/api/lab/panes')).status, 404);
  const frames = await fetch(url + '/api/lab/frames');
  assert.ok([200, 404].includes(frames.status));
  if (frames.status === 200) {
    const rows = await frames.json();
    assert.equal(rows.length, 5);
    assert.ok(rows.every((row) => typeof row.summary.pass === 'boolean'));
  }
});
test('interrupted persisted runs are marked interrupted on restart', (t) => {
  const stateDir = temporary(t);
  fs.writeFileSync(
    path.join(stateDir, 'dead-beef.json'),
    JSON.stringify({
      id: 'dead-beef',
      suiteId: 'browser-contracts',
      status: 'running',
      processId: 99999999,
      createdAt: new Date().toISOString(),
    }),
  );
  const lab = new Lab({ root: ROOT, stateDir });
  assert.equal(lab.state().runs[0].status, 'interrupted');
});
test('runner bounds runtime and records missing executables as failures', async (t) => {
  const lab = new Lab({ root: ROOT, stateDir: temporary(t), timeoutMs: 80 });
  lab.suites = () => [
    {
      id: 'timeout-fixture',
      runnable: true,
      command: { executable: process.execPath, args: ['-e', 'setInterval(()=>{}, 1000)'], cwd: ROOT },
    },
    {
      id: 'missing-runtime',
      runnable: true,
      command: { executable: '/nonexistent/mia-lab-runtime', args: [], cwd: ROOT },
    },
  ];
  lab.enqueue(['timeout-fixture', 'missing-runtime']);
  await lab.pending;
  assert.equal(lab.runs().find((r) => r.suiteId === 'timeout-fixture').status, 'timed-out');
  assert.equal(lab.runs().find((r) => r.suiteId === 'missing-runtime').status, 'failed');
  assert.ok(!fs.existsSync(lab.lock));
});
test('configured recorded report reuses the five existing pass gates and reports structured results', async (t) => {
  const trace = path.join(ROOT, 'lab/suites/browser/frames/trace.json');
  if (!fs.existsSync(trace)) return t.skip('No frame trace captured in this checkout.');
  const previous = process.env.MIA_LAB_FRAMES;
  t.after(() => {
    if (previous === undefined) delete process.env.MIA_LAB_FRAMES;
    else process.env.MIA_LAB_FRAMES = previous;
  });
  const evidence = path.join(temporary(t), 'recorded.json');
  fs.copyFileSync(trace, evidence);
  process.env.MIA_LAB_FRAMES = evidence;
  const lab = new Lab({ root: ROOT, stateDir: temporary(t) });
  lab.enqueue(['browser-report']);
  await lab.pending;
  const run = lab.runs()[0];
  assert.equal(run.tests, 5);
  assert.equal(run.results.length, 5);
  assert.equal(run.passed + run.failed, 5);
  assert.equal(run.status, run.failed ? 'failed' : 'passed');
  assert.ok(!('results' in lab.state().runs[0]));
  process.env.MIA_LAB_FRAMES = evidence + '.missing';
  assert.equal(lab.suites().find((s) => s.id === 'browser-report').runnable, false);
});
test('output is bounded while final counters survive truncation and inherited custom environment is stripped', async (t) => {
  const prior = process.env.MIA_LAB_TEST_SENTINEL;
  process.env.MIA_LAB_TEST_SENTINEL = 'must-not-reach-child';
  t.after(() => {
    if (prior === undefined) delete process.env.MIA_LAB_TEST_SENTINEL;
    else process.env.MIA_LAB_TEST_SENTINEL = prior;
  });
  const lab = new Lab({ root: ROOT, stateDir: temporary(t) });
  lab.suites = () => [
    {
      id: 'output-fixture',
      runnable: true,
      command: {
        executable: process.execPath,
        args: [
          '-e',
          "if(process.env.MIA_LAB_TEST_SENTINEL)process.exit(5);process.stdout.write('x'.repeat(200000)+'\\n# tests 4\\n# pass 3\\n# fail 0\\n# skipped 1\\n');",
        ],
        cwd: ROOT,
      },
    },
  ];
  lab.enqueue(['output-fixture']);
  await lab.pending;
  const run = lab.runs()[0];
  assert.equal(run.status, 'passed');
  assert.equal(run.tests, 4);
  assert.equal(run.passed, 3);
  assert.equal(run.skipped, 1);
  assert.equal(run.outputTruncated, true);
  assert.ok(Buffer.byteLength(run.output) <= 128 * 1024);
});

test('all Lab API routes require the current server capability before reading or executing', async (t) => {
  const { url, token, lab } = await fixture(t);
  const other = await fixture(t);
  for (const route of ['state', 'frames', 'panes', 'runs/dead-beef', 'run']) {
    for (const key of ['', other.token]) {
      const response = await fetch(url + '/api/lab/' + route, {
        method: route === 'run' ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
        ...(route === 'run' ? { body: JSON.stringify({ suiteIds: ['browser-contracts'] }) } : {}),
      });
      assert.equal(response.status, 401);
    }
  }
  assert.equal(lab.runs().length, 0);
  assert.ok(!(await (await fetch(url + '/')).text()).includes(token));
});

test('manual checks reject real profiles, copied markers, aliases and linked installations', (t) => {
  const { createHome, verifyHome } = require('../runner/disposable.cjs');
  const home = createHome(), copy = createHome();
  t.after(() => {
    for (const dir of [home, copy]) fs.rmSync(dir, { recursive: true, force: true });
  });
  for (const dir of [os.homedir(), os.userInfo().homedir, path.join(os.homedir(), '.miaos'), temporary(t)]) {
    assert.throws(() => verifyHome(dir));
  }
  const app = path.join(home, '.local/share/miaos/app');
  for (const dir of ['.miaos/ghost-cli', '.local/share/miaos/app/backend', '.local/share/miaos/hermes',
    '.local/share/miaos/bin', '.local/bin']) fs.mkdirSync(path.join(home, dir), { recursive: true });
  for (const file of ['.local/share/miaos/bin/hermes', '.local/bin/miaos-bot', '.local/bin/miaos-desktop',
    '.local/bin/ghost-cli']) fs.writeFileSync(path.join(home, file), '');
  const manifest = path.join(home, '.miaos/install-manifest.json');
  fs.writeFileSync(manifest, JSON.stringify({ miaosInstall: app }));
  verifyHome(home);
  fs.chmodSync(home, 0o755);
  assert.throws(() => verifyHome(home));
  fs.chmodSync(home, 0o700);
  fs.writeFileSync(manifest, JSON.stringify({ miaosInstall: os.homedir() }));
  assert.throws(() => verifyHome(home));
  fs.writeFileSync(manifest, JSON.stringify({ miaosInstall: app }));
  const alias = path.join(temporary(t), 'alias');
  fs.symlinkSync(home, alias);
  assert.throws(() => verifyHome(alias));
  fs.renameSync(path.join(home, '.miaos/ghost-cli'), path.join(home, 'old'));
  fs.symlinkSync(copy, path.join(home, '.miaos/ghost-cli'));
  assert.throws(() => verifyHome(home));
  fs.unlinkSync(path.join(home, '.miaos/ghost-cli'));
  fs.renameSync(path.join(home, 'old'), path.join(home, '.miaos/ghost-cli'));
  fs.copyFileSync(path.join(copy, '.mia-lab-disposable'), path.join(home, '.mia-lab-disposable'));
  assert.throws(() => verifyHome(home));
});

test('manual cycle requires the matching process and disposable loopback listener', {
  skip: process.platform !== 'linux',
}, async (t) => {
  const { verifyServer } = require('../runner/disposable.cjs');
  const home = temporary(t), cwd = path.join(home, '.local/share/miaos/app/backend');
  fs.mkdirSync(cwd, { recursive: true });
  const child = require('node:child_process').spawn(process.execPath, ['-e',
    "const s = require('node:net').createServer(); s.listen(0, '127.0.0.1', () => console.log(s.address().port));"],
    { cwd, env: { HOME: home, DB_PATH: home + '/.miaos/mia-os.db', DATA_DIR: home + '/.miaos/data' } });
  t.after(() => child.kill());
  const [data] = await require('node:events').once(child.stdout, 'data');
  const port = Number(data);
  verifyServer(home, port, child.pid);
  assert.throws(() => verifyServer(home, port + 1, child.pid));
  assert.throws(() => verifyServer(home, port, process.pid));
  assert.throws(() => verifyServer(temporary(t), port, child.pid));
});
