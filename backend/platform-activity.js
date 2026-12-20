'use strict';

// Workload report and optional private maintenance control for the platform.
// The workload snapshot itself must never
// start a gateway, read credentials, or treat a malformed registry as quiet.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const WORK_SETS = ['operations', 'turns', 'pending', 'unsolicitedTurns', 'interruptObservers'];

function registry(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('registry unavailable');
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('registry unavailable');
  }
}

function homes(home) {
  if (!home || !path.isAbsolute(home)) throw new Error('home unavailable');
  if (!fs.statSync(home).isDirectory()) throw new Error('home unavailable');
  const result = [home];
  try {
    for (const entry of fs.readdirSync(path.join(home, 'profiles'), { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('profile unavailable');
      if (entry.isDirectory()) result.push(path.join(home, 'profiles', entry.name));
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return result;
}

function alive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { if (error.code === 'ESRCH') return false; throw new Error('process unavailable'); }
}

function workloadSnapshot({ runtime, home, now = Date.now, pidAlive = alive, extraBusy = () => 0 }) {
  const observedAt = now();
  try {
    if (!runtime || runtime.closed || runtime.prerequisiteError) throw new Error('runtime unavailable');
    const client = runtime.current; // Do not call get(), connect() or start().
    let active = runtime.pendingOperations;
    if (!Number.isSafeInteger(active) || active < 0) throw new Error('runtime unavailable');
    const extra = extraBusy();
    if (!Number.isSafeInteger(extra) || extra < 0) throw new Error('work unavailable');
    active += extra;
    let scheduled = 0;
    if (client) {
      if (client.shutdownRequested || client.externalGateway || client.configuredUrl) throw new Error('runtime transition or external ownership');
      // Quiet-chat compaction has a delayed timer and can then wait on the
      // network without an active chat turn. Neither phase is idle proof.
      if (!(client.idleCompactions instanceof Map)) throw new Error('compaction state unavailable');
      scheduled += client.idleCompactions.size;
      for (const name of WORK_SETS) {
        const work = client[name];
        if (!(work instanceof Map || work instanceof Set)) throw new Error('work unavailable');
        active += work.size;
      }
    }
    let background = 0;
    for (const dir of homes(home)) {
      const cron = registry(path.join(dir, 'cron', 'jobs.json'));
      const jobs = cron === null ? [] : Array.isArray(cron) ? cron : cron.jobs;
      if (!Array.isArray(jobs)) throw new Error('schedule unavailable');
      for (const job of jobs) {
        if (!job || typeof job !== 'object' || Array.isArray(job)) throw new Error('schedule unavailable');
        if (job.enabled !== false && job.state !== 'paused') scheduled++;
      }
      const processes = registry(path.join(dir, 'processes.json'));
      if (processes !== null && typeof processes !== 'object') throw new Error('processes unavailable');
      const entries = processes === null ? [] : Array.isArray(processes) ? processes : Object.values(processes);
      for (const entry of entries.flat()) {
        const pid = Number(entry?.pid);
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('process unavailable');
        if (pidAlive(pid)) background++;
      }
    }
    return { version: 1, observedAt, state: active || background || scheduled ? 'busy' : 'idle', active, background, scheduled };
  } catch (_) {
    return { version: 1, observedAt, state: 'unknown' };
  }
}

// Optional Unix socket only, chmod600. A reverse proxy cannot accidentally
// publish it. The installer supplies a private parent directory per runtime.
async function prepareSocket(socketPath) {
  const parent = fs.lstatSync(path.dirname(socketPath));
  if (!parent.isDirectory() || parent.uid !== process.getuid() || (parent.mode & 0o077)) throw new Error('Activity socket parent must be private and owned by this user');
  let old;
  try { old = fs.lstatSync(socketPath); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (!old.isSocket() || old.uid !== process.getuid()) throw new Error('Activity socket ownership conflict');
  await new Promise((resolve, reject) => {
    const probe = net.connect(socketPath);
    probe.setTimeout(1000);
    probe.once('connect', () => { probe.destroy(); reject(new Error('Activity socket already active')); });
    probe.once('timeout', () => { probe.destroy(); reject(new Error('Activity socket ownership uncertain')); });
    probe.once('error', error => error.code === 'ECONNREFUSED' ? resolve() : reject(new Error('Activity socket ownership uncertain')));
  });
  const current = fs.lstatSync(socketPath);
  if (current.ino !== old.ino || current.dev !== old.dev || !current.isSocket()) throw new Error('Activity socket changed');
  fs.unlinkSync(socketPath); // Only our verified, dead socket in our private directory.
}

async function startActivityServer({ socketPath, snapshot, admission = null }) {
  if (!socketPath || !path.isAbsolute(socketPath)) throw new Error('An absolute activity socket is required');
  await prepareSocket(socketPath);
  const server = http.createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST' && ['/drain', '/release'].includes(req.url) && admission?.supported) {
      let text = '', size = 0;
      req.on('error', () => {});
      req.on('data', chunk => { size += chunk.length; if (size > 128) req.destroy(); else text += chunk; });
      req.on('end', () => {
        let body;
        try { body = JSON.parse(text); } catch { res.writeHead(400).end('{}'); return; }
        if (Object.keys(body ?? {}).length !== 1 || typeof body.id !== 'string' || !/^[a-f0-9]{32}$/.test(body.id)) { res.writeHead(400).end('{}'); return; }
        const ok = req.url === '/drain' ? admission.acquire(body.id, snapshot) : admission.release(body.id);
        res.writeHead(ok ? 200 : 409).end(JSON.stringify({ ok }));
      });
      return;
    }
    if (req.method !== 'GET' || req.url !== '/activity') { res.writeHead(404); res.end('{}'); return; }
    let result;
    try { result = snapshot(); } catch (_) { result = { version: 1, observedAt: Date.now(), state: 'unknown' }; }
    res.writeHead(result.state === 'unknown' ? 503 : 200);
    res.end(JSON.stringify({ ...result, ...(admission?.supported ? { admission: admission.status() } : {}) }));
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.maxConnections = 4;
  // A live socket or any non-socket file remains an ownership conflict.
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      try { fs.chmodSync(socketPath, 0o600); }
      catch (error) { server.close(); reject(error); return; }
      server.unref(); resolve(server);
    });
  });
}

module.exports = { workloadSnapshot, startActivityServer };
