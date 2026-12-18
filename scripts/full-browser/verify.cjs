// Run from the designated viewer device, with the isolated fixture already
// open. Verify the marker before dispatching any input to the desktop.
const { chromium } = require('playwright-core');
const assert = require('node:assert/strict');
const { isIPv4 } = require('node:net');
async function verify() {
  const url = new URL(process.env.MIA_VIEWER_URL);
  assert(url.protocol === 'http:' && isIPv4(url.hostname) && url.hostname.split('.')[0] === '100');
  const browser = await chromium.launch({ channel: 'chrome', chromiumSandbox: true });
  try {
    const p = await browser.newPage({ viewport: { width: 900, height: 563 } });
    p.setDefaultTimeout(7000);
    let precise = false;
    p.on('websocket', (socket) => {
      if (socket.url().endsWith('/wheel'))
        socket.on('framereceived', ({ payload }) => {
          precise = payload === 'ready';
        });
    });
    await p.goto(url.href);
    await p.waitForFunction(() => document.querySelector('canvas')?.width === 1440);
    await p.waitForTimeout(650);
    assert(precise, 'No native scroll connection');
    const samples = await p.evaluate(async () => {
      const canvas = document.querySelector('canvas'),
        ctx = canvas.getContext('2d');
      const marker = () =>
        Array.from(ctx.getImageData(470, 845, 1, 1).data)
          .slice(0, 3)
          .join();
      if (marker() !== '0,0,127')
        throw Error('Open the scroll fixture at the initial position with both sidebars visible');
      const results = [];
      for (let trial = 0; trial < 3; trial++) {
        for (const [x, dy, expected] of [
          [505, 180, '180,0,127'],
          [505, -180, '0,0,127'],
          [290, 120, '0,120,127'],
          [290, -120, '0,0,127'],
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
    console.log(JSON.stringify({ milliseconds: samples, matched: samples.length }));
  } finally {
    await browser.close();
  }
}
verify().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
