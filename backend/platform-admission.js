'use strict';

// Optional platform maintenance barrier. Acquiring it and observing the local
// workload happen in the same event-loop turn: a quiet snapshot cannot be
// followed by a newly admitted request before the barrier is armed. The host
// supervisor owns the durable fence outside this process and keeps it through
// a restart; this process must never clear that file itself.
const fs = require('node:fs');
const path = require('node:path');
const VALID_ID = /^[a-f0-9]{32}$/;

// Control is a root-owned directory bind, never a runtime-writable socket.
// Verify the mount itself, not just a possibly empty fallback directory. A
// directory bind follows atomic renames, unlike a single-file bind.
function hostFenceReader(file) {
  const dir = '/etc/mia-platform/control';
  if (process.platform !== 'linux' || file !== dir + '/maintenance.json') return null;
  function verifyDirectory() {
    for (let p = dir; ; p = path.dirname(p)) {
      const stat = fs.lstatSync(p);
      if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022)) throw Error('Untrusted supervisor directory');
      if (p === '/') return;
    }
  }
  let initial;
  try {
    verifyDirectory();
    const mounts = fs.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
      .map(line => line.split(' ')).filter(fields => fields[4] === dir);
    if (mounts.length !== 1 || !mounts[0][5].split(',').includes('ro')) return null;
    initial = fs.lstatSync(dir);
  } catch { return null; }
  return () => {
    const verified = () => {
      verifyDirectory();
      const current = fs.lstatSync(dir);
      if (current.dev !== initial.dev || current.ino !== initial.ino) throw Error('Supervisor directory changed');
    };
    // Only ENOENT on the final file is a release, never on a parent.
    try { verified(); } catch { throw Error('Missing supervisor directory'); }
    let fd;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.uid !== 0 || st.nlink !== 1 || (st.mode & 0o022) || st.size > 4096)
        throw Error('Untrusted supervisor state');
      return JSON.parse(fs.readFileSync(fd, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') {
        try { verified(); } catch { throw Error('Missing supervisor directory'); }
      }
      throw error;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
  };
}

function createAdmissionBarrier({ fenceFile = '', enabled = false, read = hostFenceReader(fenceFile) } = {}) {
  let held = null, uncertain = false, requests = 0;
  const supported = enabled && path.isAbsolute(fenceFile) && typeof read === 'function';
  if (supported) {
    try {
      const fence = read(fenceFile);
      if (fence?.version !== 1 || typeof fence.id !== 'string' || !VALID_ID.test(fence.id)) uncertain = true;
      else held = fence.id;
    } catch (error) { if (error.code !== 'ENOENT') uncertain = true; }
  }
  const unavailable = () => Object.assign(new Error('Mia is preparing for platform maintenance. Try again when it is ready.'), { code: 'PLATFORM_MAINTENANCE' });
  return {
    supported,
    assertAdmission() { if (supported && (held || uncertain)) throw unavailable(); },
    enter() {
      this.assertAdmission();
      requests++;
      let ended = false;
      return () => { if (!ended) { ended = true; requests--; } };
    },
    activeRequests: () => requests,
    status: () => ({ supported, blocked: !!held || uncertain, uncertain, id: held }),
    // Only the current trusted file controls admission. Never accept a
    // supervisor operation or ID from the activity socket.
    observe(snapshot) {
      if (!supported || uncertain) return null;
      let fence;
      try { fence = read(fenceFile); }
      catch (error) {
        if (error.code !== 'ENOENT') { uncertain = true; return null; }
        if (held && !this.release(held)) return null;
        return snapshot();
      }
      if (fence?.version !== 1 || typeof fence.id !== 'string' || !VALID_ID.test(fence.id) ||
          (held && fence.id !== held)) { uncertain = true; return null; }
      let result;
      const drained = this.acquire(fence.id, () => (result = snapshot()));
      if (!drained && result?.state !== 'busy') return null;
      return result;
    },
    acquire(id, snapshot) {
      if (!supported || uncertain || !VALID_ID.test(id)) return false;
      if (held && held !== id) return false;
      // The supervisor must establish its durable fence before asking any
      // runtime to drain. Otherwise a restart could silently reopen admission.
      let fence;
      try { fence = read(fenceFile); } catch { return false; }
      if (fence?.version !== 1 || fence.id !== id) return false;
      // Arm first. Do not await between the fence and the fresh observation.
      const previous = held;
      held = id;
      let state;
      try { state = snapshot(); } catch { /* unknown never permits maintenance */ }
      if (state?.state !== 'idle' || state.active !== 0 || state.background !== 0 || state.scheduled !== 0 || requests !== 0) {
        held = previous; return false;
      }
      return true;
    },
    release(id) {
      if (!supported || uncertain || !VALID_ID.test(id) || held !== id) return false;
      // The supervisor must clear its durable fence first. If it remains,
      // release is refused rather than reopening a restarting runtime.
      try { read(fenceFile); return false; }
      catch (error) { if (error.code !== 'ENOENT') return false; }
      held = null; return true;
    },
  };
}

function admissionMiddleware(admission) {
  return (req, res, next) => {
    if (req.method === 'GET' && (req.path || req.url) === '/healthz') return next();
    let done;
    try { done = admission.enter(); }
    catch {
      res.statusCode = 503;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Retry-After', '15');
      res.end(JSON.stringify({ error: 'platform_maintenance' })); return;
    }
    // A closed transport does not cancel an async handler. With no confirmed
    // completion event, retain the lease: maintenance must fail closed rather
    // than interrupt work abandoned by its browser. Recovery is explicit.
    res.once('finish', done);
    next();
  };
}

const platformAdmission = createAdmissionBarrier({
  enabled: !!process.env.MIAOS_PLATFORM_ACTIVITY_SOCKET,
  fenceFile: process.env.MIAOS_PLATFORM_MAINTENANCE_FILE || '',
});
module.exports = { createAdmissionBarrier, platformAdmission, admissionMiddleware };
