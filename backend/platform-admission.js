'use strict';

// Optional platform maintenance barrier. Acquiring it and observing the local
// workload happen in the same event-loop turn: a quiet snapshot cannot be
// followed by a newly admitted request before the barrier is armed. The host
// supervisor owns the durable fence outside this process and keeps it through
// a restart; this process must never clear that file itself.
const fs = require('node:fs');
const path = require('node:path');
const VALID_ID = /^[a-f0-9]{32}$/;

function createAdmissionBarrier({ fenceFile = '', enabled = false, read = file => JSON.parse(fs.readFileSync(file, 'utf8')) } = {}) {
  let held = null, uncertain = false, requests = 0;
  const supported = enabled && path.isAbsolute(fenceFile);
  if (supported) {
    try {
      const fence = read(fenceFile);
      if (fence?.version !== 1 || !VALID_ID.test(fence.id)) uncertain = true;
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
    status: () => ({ supported, blocked: !!held || uncertain, uncertain }),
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
