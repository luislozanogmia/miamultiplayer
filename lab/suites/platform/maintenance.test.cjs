'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');
const { createAdmissionBarrier } = require('../../../backend/platform-admission');
const { startActivityServer } = require('../../../backend/platform-activity');

// Lab runs as an ordinary user without the installed Linux process tree.
function readLocalReport(socketPath) {
  return new Promise((resolve, reject) => {
    const req = require('node:http').get({ socketPath, path: '/activity', agent: false }, res => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(Error('Activity unavailable'));
        try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.setTimeout(2000, () => req.destroy(Error('Activity unavailable')));
  });
}

// Substitute the supervisor mount and kernel peer inspection. No Docker
// socket, installed settings, cloud credential or machine action is used.
test('SDK reads the Mia socket and observes a complete supervisor fence cycle', async (t) => {
  const { collectMachineActivity } = await import(pathToFileURL(process.argv[2]).href);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-maintenance-'));
  const socketPath = path.join(dir, 'activity.sock');
  const fenceFile = path.join(dir, 'maintenance.json');
  const gate = createAdmissionBarrier({
    enabled: true, fenceFile, read: (file) => JSON.parse(fs.readFileSync(file, 'utf8')),
  });
  const server = await startActivityServer({
    socketPath,
    admission: gate,
    snapshot: () => ({
      version: 1, observedAt: Date.now(), state: gate.activeRequests() ? 'busy' : 'idle',
      active: gate.activeRequests(), background: 0, scheduled: 0,
    }),
  });
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const id = 'a'.repeat(32);
  const collect = () => collectMachineActivity(
    { team: 'lab', members: [], data: dir, idleInputCoverage: true },
    { docker: async () => '', read: (file) => file.endsWith('input.sock') ? {
      version: 1, state: 'ready', observedAt: Date.now(), epoch: 'b'.repeat(32), generation: 0, pendingChanges: 0,
      maintenance: { supported: true, blocked: false, uncertain: false, id: null, activeRequests: 0, websockets: 0 },
    } : readLocalReport(socketPath) },
  );
  assert.equal((await collect()).idle, true);
  const finish = gate.enter();
  fs.writeFileSync(fenceFile, JSON.stringify({ version: 1, id }));
  assert.equal((await collect()).idle, false);
  assert.equal(gate.status().blocked, false);
  finish();
  const held = await readLocalReport(socketPath);
  assert.deepEqual(held.admission, { supported: true, blocked: true, uncertain: false, id });
  assert.equal((await collect()).idle, false);
  assert.throws(() => gate.enter(), { code: 'PLATFORM_MAINTENANCE' });
  fs.unlinkSync(fenceFile);
  assert.equal((await collect()).idle, true);
  fs.writeFileSync(fenceFile, '{');
  await assert.rejects(readLocalReport(socketPath), /unavailable/);
  assert.equal((await collect()).idle, false);
});
