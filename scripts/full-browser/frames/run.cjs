'use strict';
const { chromium } = require('playwright-core');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { cases } = require('./compare.cjs');
const { execFileSync } = require('node:child_process');
const viewerUrl = new URL(process.env.MIA_VIEWER_URL);
const localIP = execFileSync('tailscale', ['ip', '-4'], { encoding: 'utf8' }).trim();
assert(
  viewerUrl.protocol === 'http:' &&
    viewerUrl.hostname === localIP &&
    !viewerUrl.username &&
    !viewerUrl.password,
  'Use a same-host lab viewer',
);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.timeOrigin + performance.now();
async function sample(kind, mode, run) {
  const child = spawn('python3', [__dirname + '/sample.py', kind, mode], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let text = '';
  child.stdout.on('data', (b) => (text += b));
  const done = once(child, 'close');
  try {
    await Promise.race([
      once(child.stdout, 'data'),
      done.then(() => {
        throw Error('Sampler stopped before fixture detection');
      }),
    ]);
    const offsets = JSON.parse(text.split('\n')[0]);
    await run(offsets);
    await sleep(500);
  } finally {
    child.kill();
    await done;
  }
  return JSON.parse(text.split('\n')[1]);
}
async function suite() {
  const result = { native: {}, viewer: {} };
  const b = await chromium.launch({
    channel: 'chrome',
    headless: false,
    chromiumSandbox: true,
    args: [
      '--window-size=1440,1080',
      '--window-position=0,0',
      '--disable-gpu',
      '--disable-smooth-scrolling',
      '--disable-background-networking',
    ],
  });
  try {
    const p = await b.newPage({ viewport: null });
    p.setDefaultTimeout(8000);
    const devtools = await p.context().newCDPSession(p);
    await p.addInitScript(() => {
      window.eventTimes = [];
      for (const name of ['wheel', 'keydown'])
        window.addEventListener(
          name,
          () => {
            window.eventTimes.push(performance.timeOrigin + performance.now());
          },
          { capture: true, passive: true },
        );
    });
    let ready = false;
    p.on('websocket', (s) => {
      if (s.url().endsWith('/wheel'))
        s.on('framereceived', ({ payload }) => {
          ready = payload === 'ready';
        });
    });
    for (const mode of ['native', 'viewer']) {
      const remote = mode === 'viewer';
      await p.goto(remote ? viewerUrl.href : 'http://127.0.0.1:18911/frames');
      if (remote)
        await p.waitForFunction(
          () => document.querySelector('canvas')?.getBoundingClientRect().width === 1440,
        );
      await sleep(850);
      if (remote) assert(ready, 'Direct scroll connection unavailable');
      const origin = await p.evaluate(() => [
        screenX + Math.round((outerWidth - innerWidth) / 2),
        screenY + outerHeight - innerHeight,
      ]);
      for (const [kind, period] of Object.entries(cases)) {
        const dispatch = [];
        let begin;
        const traces = await sample(kind, mode, async (offsets) => {
          const [sx, sy] = offsets.at(-1),
            x = sx - origin[0],
            y = sy - origin[1];
          if (remote) {
            const box = await p.locator('canvas').boundingBox();
            assert(
              Math.abs(x - box.x - offsets[0][0]) < 2 && Math.abs(y - box.y - offsets[0][1]) < 2,
              'Source and viewer fixture positions disagree',
            );
          }
          const click = (a, b) => p.mouse.click(x + a, y + b);
          await click(45, 70);
          await sleep(250);
          begin = now();
          if (kind === 'animation') {
            await click(165, 70);
            await sleep(4700);
            return;
          }
          if (kind === 'typing') await click(50, 34);
          await p.mouse.move(x + (kind === 'list' ? 180 : 480), y + 235);
          await sleep(200);
          await p.evaluate(() => {
            window.eventTimes = [];
          });
          const outstanding = [];
          const base = now();
          for (let i = 0; i < 60; i++) {
            await sleep(Math.max(0, base + i * period - now()));
            dispatch.push(now());
            if (kind === 'typing') await p.keyboard.press('m');
            else
              outstanding.push(
                devtools.send('Input.dispatchMouseEvent', {
                  type: 'mouseWheel',
                  x: x + (kind === 'list' ? 180 : 480),
                  y: y + 235,
                  deltaX: 0,
                  deltaY: 20,
                }),
              );
          }
          await Promise.all(outstanding);
        });
        const start = dispatch[0] ?? begin;
        const pixels = traces.map((a) => a.filter(([, t]) => t >= start));
        const events = kind === 'animation' ? [] : await p.evaluate(() => window.eventTimes);
        result[mode][kind] = { dispatch, events, pixels };
        console.log(
          mode,
          kind,
          pixels.map((a) => [a.length, a.at(-1)?.[0]]),
        );
      }
    }
  } finally {
    await b.close();
  }
  fs.writeFileSync('frames/trace.json.tmp', JSON.stringify(result));
  fs.renameSync('frames/trace.json.tmp', 'frames/trace.json');
}
suite().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
