'use strict';

const commandLocks = new Map();

async function withHubCommandLock(key, run) {
  const previous = commandLocks.get(key) || Promise.resolve();
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const current = previous.then(() => held);
  commandLocks.set(key, current);
  await previous;
  try { return await run(); }
  finally {
    release();
    if (commandLocks.get(key) === current) commandLocks.delete(key);
  }
}

// Keep the local Hermes continuation tied to the Hub run after its first
// reply. A stopped or unreachable run must not keep using local tools.
function createHubLiveCommandMonitor({ status, stop, intervalMs = 3000, maxMisses = 2, start = true }) {
  let closed = false, checking = false, misses = 0, timer = null;
  async function tick() {
    if (closed || checking) return;
    checking = true;
    try {
      let active = false;
      try {
        const result = await status();
        misses = 0;
        active = result?.active === true;
      } catch (_) {
        misses += 1;
        if (misses < maxMisses) return;
      }
      if (!active && await stop()) close();
    } finally { checking = false; }
  }
  function close() {
    closed = true;
    if (timer) clearInterval(timer);
  }
  if (start) {
    timer = setInterval(() => { tick().catch(() => {}); }, intervalMs);
    timer.unref?.();
  }
  return { tick, close, get closed() { return closed; } };
}

module.exports = { createHubLiveCommandMonitor, withHubCommandLock };
