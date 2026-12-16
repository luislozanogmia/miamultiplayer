const { chromium } = require('playwright-core'),
  assert = require('node:assert/strict'),
  fs = require('fs'),
  { spawn } = require('child_process');
const sleep = (t) => new Promise((r) => setTimeout(r, t));
const origin = 'http://127.0.0.1:16915/',
  get = async (path) => (await fetch(origin + path)).text();
const passive = true;
const result = { passive, at: new Date().toISOString(), native: {}, hybrid: {} };
let viewOffset;
async function sample(kind, mode, run) {
  const child = spawn('python3', [__dirname + '/sample.py', kind, mode, ...viewOffset.map(String)], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let out = '';
  child.stdout.on('data', (b) => (out += b));
  const done = new Promise((resolve) => child.once('close', resolve));
  await Promise.race([
    new Promise((r) => child.stdout.once('data', r)),
    done.then(() => {
      throw Error('X11 sampler exited before startup');
    }),
  ]);
  try {
    await run();
    await sleep(350);
  } finally {
    child.kill();
    await done;
  }
  const frames = JSON.parse(out.split('\n')[1]);
  console.log(
    mode,
    kind,
    frames.map((a) => [a.length, a[0], a[1], a.at(-1)]),
  );
  return frames;
}
(async () => {
  const b = await chromium.launch({
    channel: 'chrome',
    headless: false,
    chromiumSandbox: true,
    env: { ...process.env, DISPLAY: ':196' },
    args: [
      '--window-size=1600,1125',
      '--window-position=0,0',
      '--disable-gpu',
      '--disable-background-networking',
      '--renderer-process-limit=1',
    ],
  });
  try {
    for (let i = 0; i < 70; i++) {
      try {
        await get('start');
        break;
      } catch {
        await sleep(100);
      }
    }
    const p = await b.newPage({ viewport: null });
    p.setDefaultTimeout(6500);
    for (const mode of ['native', 'hybrid']) {
      const hybrid = mode === 'hybrid';
      await p.goto(hybrid ? 'http://127.0.0.1:16914/' : origin + 'text');
      const f = hybrid ? p.frameLocator('#stage iframe') : p;
      await f.locator('#entry').click();
      await sleep(600);
      console.log(
        mode,
        await p.evaluate(() => [
          innerWidth,
          innerHeight,
          screenY,
          outerHeight,
          document.querySelector('#stage iframe')?.getBoundingClientRect(),
        ]),
      );
      viewOffset = await p.evaluate((h) => {
        const c = h
          ? document.querySelector('#pixel canvas').getBoundingClientRect()
          : { left: 0, top: 0, width: 1600 };
        if (c.width !== 1600) throw Error('Unexpected width ' + c.width);
        return [
          screenX + Math.round((outerWidth - innerWidth) / 2 + c.left),
          screenY + Math.round(outerHeight - innerHeight + c.top),
        ];
      }, hybrid);
      console.log('offset', viewOffset);
      for (const kind of ['typing', 'list', 'page']) {
        if (kind !== 'typing') await p.mouse.move(kind === 'page' ? 800 : 200, 410);
        await sleep(200);
        await p.evaluate(
          ({ kind, hybrid }) => {
            const d = hybrid ? document.querySelector('#stage iframe').contentDocument : document;
            const read = () =>
              kind === 'typing'
                ? d.querySelector('#entry').value.length
                : (kind === 'page' ? d.defaultView.scrollY : d.querySelector('aside').scrollTop) / 35;
            window.changes = [];
            window.running = true;
            let last = 0;
            function frame() {
              const v = read();
              if (v !== last) {
                changes.push([v, performance.timeOrigin + performance.now()]);
                last = v;
              }
              if (running) requestAnimationFrame(frame);
            }
            requestAnimationFrame(frame);
          },
          { kind, hybrid },
        );
        const dispatch = [];
        const pixels = await sample(kind, mode, async () => {
          for (let i = 0; i < 60; i++) {
            dispatch.push(performance.timeOrigin + performance.now());
            if (kind === 'typing') await p.keyboard.press('m');
            else await p.mouse.wheel(0, 35);
            await sleep(48 + ((i * 7) % 17));
          }
        });
        const changes = await p.evaluate(() => {
          running = false;
          return changes;
        });
        result[mode][kind] = { dispatch, pixels, changes };
        if (hybrid) {
          const state = JSON.parse(await get('state')),
            feedback = await p.evaluate(() => miaFeedback());
          assert.equal(feedback.errors, 0);
          assert.equal(feedback.pending, 0);
          if (kind === 'typing') assert.equal(state.value, 'm'.repeat(60));
          else assert.equal(state[kind === 'page' ? 'y' : 'list'], 2100);
        }
      }
    }
    await get('switch');
    await p.waitForFunction(() => document.querySelector('#status').textContent === 'Chromium view');
    await sleep(600);
    const pixels = await sample('animation', 'hybrid', async () => {
      await get('play');
      await sleep(5200);
    });
    result.hybrid.animation = { pixels, changes: [] };
    for (const name of ['typing', 'list', 'page']) {
      for (const mode of ['hybrid', 'native'])
        for (const t of result[mode][name].pixels) assert(t[0][0] === 0 && t.at(-1)[0] === 60);
    }
    for (const t of pixels) assert.equal(t.at(-1)[0], 180);
    fs.writeFileSync(__dirname + '/trace.json', JSON.stringify(result));
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
