import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createHubLiveCommandMonitor, withHubCommandLock } = require('./hub-live-command-monitor');

test('two commands for the same bot and person cannot start parallel gateway sessions', async () => {
  const events = [];
  let finishFirst;
  const first = withHubCommandLock('team/channel/bot/person', async () => {
    events.push('first start');
    await new Promise((resolve) => { finishFirst = resolve; });
    events.push('first finish');
  });
  const second = withHubCommandLock('team/channel/bot/person', async () => { events.push('second start'); });
  await Promise.resolve();
  assert.deepEqual(events, ['first start']);
  finishFirst();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first start', 'first finish', 'second start']);
});

test('a canceled Hub goal interrupts its local continuation before another tool call', async () => {
  let active = true, interrupted = false, toolsUsed = 0;
  const monitor = createHubLiveCommandMonitor({ start: false,
    status: async () => ({ active }),
    stop: async () => { interrupted = true; return true; },
  });
  const tool = () => { if (!interrupted) toolsUsed += 1; };
  await monitor.tick();
  tool();
  assert.equal(toolsUsed, 1);
  active = false;
  await monitor.tick();
  tool();
  assert.equal(toolsUsed, 1, 'no tool runs after the cancellation check');
  assert.equal(monitor.closed, true);
});

test('two missed status checks fail closed; a failed interrupt is retried', async () => {
  let attempts = 0, stops = 0;
  const monitor = createHubLiveCommandMonitor({ start: false, maxMisses: 2,
    status: async () => { attempts++; throw new Error('offline'); },
    stop: async () => { stops++; return stops > 1; },
  });
  await monitor.tick();
  assert.equal(stops, 0);
  await monitor.tick();
  assert.equal(stops, 1);
  assert.equal(monitor.closed, false);
  await monitor.tick();
  assert.equal(stops, 2);
  assert.equal(attempts, 3);
  assert.equal(monitor.closed, true);
});
