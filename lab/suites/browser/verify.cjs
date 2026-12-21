// Run from the designated viewer device, with the isolated fixture already
// open. Verify the marker before dispatching any input to the desktop.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');

async function verify() {
  const url = new URL(process.env.MIA_VIEWER_URL);
  assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/');
  const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true });
  try {
    const p = await browser.newPage({ viewport: { width: 1200, height: 760 } });
    p.setDefaultTimeout(7000);
    let precise = false;
    p.on('websocket', (socket) => {
      if (socket.url().endsWith('/wheel'))
        socket.on('framereceived', ({ payload }) => {
          precise = payload === 'ready';
        });
    });
    await p.goto(url.href);
    await p.waitForTimeout(1700);
    // The disposable lab profile has no AI provider. Keep its setup dialog off the measured pixels.
    await p.addStyleTag({ content: '#harnessOnboarding,#harnessOnboardingOverlay{display:none!important}' });
    await p.evaluate(() => {
      document.querySelector('#harnessOnboardingClose')?.click();
      if (document.querySelector('#localBrowserOverlay').hidden)
        document.querySelector('[data-tools-action="web-browser"]').click();
      if (document.body.classList.contains('browser-sidebar-open')) document.querySelector('#localBrowserSidebarBtn').click();
      if (!document.body.classList.contains('browser-mia-collapsed')) document.querySelector('#localBrowserMiaToggle').click();
    });
    await p.waitForFunction(() => document.querySelector('.remote-surface canvas')?.width === 1200);
    await p.waitForTimeout(650);
    assert(precise, 'No native scroll connection');
    const samples = await p.evaluate(async () => {
      const canvas = document.querySelector('.remote-surface canvas'),
        ctx = canvas.getContext('2d');
      const marker = () =>
        Array.from(ctx.getImageData(100, 710, 1, 1).data)
          .slice(0, 3)
          .join();
      if (marker() !== '0,0,127')
        throw Error('Open the scroll fixture at the initial position in the browser display');
      const results = [];
      for (let trial = 0; trial < 3; trial++) {
        for (const [x, dy, expected] of [
          [505, 180, '180,0,127'],
          [505, -180, '0,0,127'],
          [115, 120, '0,120,127'],
          [115, -120, '0,0,127'],
          [505, 7, '7,0,127'],
          [505, -7, '0,0,127'],
        ]) {
          const start = performance.now();
          canvas.dispatchEvent(
            new WheelEvent('wheel', {
              bubbles: true,
              cancelable: true,
              clientX: x,
              clientY: 215,
              deltaY: dy,
            }),
          );
          do {
            await new Promise(requestAnimationFrame);
          } while (marker() !== expected && performance.now() - start < 1500);
          if (marker() !== expected) throw Error('Missing or incorrect scroll pixels');
          results.push(Math.round(performance.now() - start));
          await new Promise((resolve) => setTimeout(resolve, 160));
        }
      }
      return results;
    });
    // Full mode uses the same toolbar as the three-pane layout.
    const left = p.locator('#localBrowserSidebarBtn');
    const right = p.locator('#localBrowserMiaToggle');
    for (const button of [left, right, left, right]) {
      const before = await p.locator('.remote-surface').boundingBox();
      for (const control of [left, right]) {
        const box = await control.boundingBox();
        assert(box && box.y > before.y + 36 && box.y + box.height <= before.y + 80,
          'Both pane controls must stay in the address toolbar');
      }
      await button.evaluate(el => el.click());
      await p.waitForFunction(width => {
        const surface = document.querySelector('.remote-surface').getBoundingClientRect();
        const canvas = document.querySelector('.remote-surface canvas')?.getBoundingClientRect();
        return surface.width !== width && canvas && Math.abs(canvas.width - surface.width) < 1;
      }, before.width);
    }
    assert.equal((await p.locator('.remote-surface').boundingBox()).width, 1200);
    console.log(JSON.stringify({ milliseconds: samples, matched: samples.length }));
  } finally {
    await browser.close();
  }
}
verify().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
