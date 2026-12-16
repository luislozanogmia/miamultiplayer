const { chromium } = require('playwright-core'),
  assert = require('node:assert/strict');
const get = async (path) => (await fetch('http://127.0.0.1:16915/' + path)).text();
const state = async () => JSON.parse(await get('state'));
async function until(check, label) {
  for (let i = 0; i < 65; i++) {
    try {
      if (await check()) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 80));
  }
  throw Error(label + ' ' + JSON.stringify(await state()));
}
(async () => {
  const b = await chromium.launch({
    channel: 'chrome',
    chromiumSandbox: true,
    args: ['--disable-gpu', '--renderer-process-limit=1', '--disable-background-networking'],
  });
  try {
    await until(() => get('start'), 'start');
    const p = await b.newPage({ viewport: { width: 1600, height: 1038 } });
    p.setDefaultTimeout(6000);
    p.on('websocket', (s) => {
      if (s.url().endsWith('/fast'))
        s.on('framereceived', ({ payload }) => {
          for (const e of JSON.parse(payload).events || [])
            if (e.type === 2) console.log('snapshot', e.data.initialOffset);
        });
    });
    p.on('pageerror', (e) => console.log('page error', e.message.slice(0, 130)));
    await p.goto('http://127.0.0.1:16914/');
    const f = p.frameLocator('#stage iframe');
    async function local(text) {
      await f.locator('#entry').click();
      await p.keyboard.press('Control+a');
      await p.keyboard.type(text, { delay: 16 });
      await until(async () => (await state()).value === text, 'typed text');
      await f.locator('button').click();
      await until(async () => (await state()).clicks === (text === 'first@mia' ? 1 : 3), 'click');
      const start = (await state()).y;
      console.log(
        'before',
        start,
        await f.locator('body').evaluate((n) => n.ownerDocument.defaultView.scrollY),
      );
      await p.mouse.move(400, 410);
      await p.mouse.wheel(0, 5);
      await p.waitForTimeout(220);
      console.log(
        'after',
        await state(),
        await f.locator('body').evaluate((n) => n.ownerDocument.defaultView.scrollY),
        await p.evaluate(() => miaFeedback()),
      );
      await until(async () => (await state()).y === start + 5, 'precise local scroll');
      await p.waitForTimeout(400);
      assert.equal(await f.locator('body').evaluate((n) => n.ownerDocument.defaultView.scrollY), start + 5);
      assert.equal(await f.locator('#entry').inputValue(), text);
      console.log('local', text, await state(), await p.evaluate(() => miaFeedback()));
    }
    await local('first@mia');
    assert.equal(await get('monitor'), 'checked');
    if (process.env.LAB_SCREENSHOTS) await p.screenshot({ path: 'hybrid.png' });
    // Keep scroll, clicks and edits in order, including a rapid reversal.
    for (const dy of [47, 57, 23, 41, -30, -56, -11]) await p.mouse.wheel(0, dy);
    await f.locator('button').click();
    await until(async () => {
      const s = await state();
      return s.y === 76 && s.clicks === 2;
    }, 'reversal then click');
    await p.mouse.move(400, 410);
    await p.mouse.wheel(0, -71);
    await until(async () => (await state()).y === 5, 'return to offset');
    console.log('wheel burst, reversal and click passed');
    await get('switch');
    await p.waitForFunction(
      () =>
        document.querySelector('#stage').hidden &&
        document.querySelector('#status').textContent === 'Chromium view',
    );
    await p.waitForFunction(() => {
      const c = document.querySelector('#pixel canvas'),
        v = c.getContext('2d').getImageData(550, 300, 1, 1).data[0];
      if (v === 160 || v === 16) (window.colors ??= new Set()).add(v);
      return window.colors?.size === 2;
    });
    await p.mouse.click(110, 80);
    await p.keyboard.type('test');
    await p.keyboard.press('Shift+Digit2');
    await until(async () => (await state()).value === 'test@', 'native typing');
    if (process.env.LAB_SCREENSHOTS) await p.screenshot({ path: 'native.png' });
    console.log('native animation and typing passed');
    assert.equal(await get('monitor'), 'checked');
    await p.mouse.move(420, 425);
    await p.mouse.wheel(0, 5);
    await p.waitForTimeout(500);
    const y = (await state()).y;
    assert.equal(y, 5, 'native five-pixel gesture');
    await p.mouse.wheel(0, 5);
    await p.waitForTimeout(350);
    assert.equal((await state()).y, 10);
    await p.mouse.wheel(0, -10);
    await until(async () => (await state()).y === 0, 'native reversal');
    console.log('native first scroll', y, 'and reversal passed');
    await get('back');
    await local('again@mia');
    assert.equal(await p.evaluate(() => miaFeedback().errors), 0);
  } finally {
    await b.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
