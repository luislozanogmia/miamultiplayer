// Run with /panes open in the isolated display. Sample the real viewer canvas
// on each animation frame. Measure new page pixels, not just a changed DOM width.
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright-core');
async function run() {
  const url = new URL(process.env.MIA_VIEWER_URL);
  assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/');
  const browser = await chromium.launch({
    channel: 'chrome',
    headless: false,
    chromiumSandbox: true,
    args: ['--disable-gpu'],
  });
  try {
    const p = await browser.newPage({ viewport: { width: 1436, height: 855 } });
    if (process.env.MIA_PANE_BUNDLE)
      await p.route('**/browser-display.js*', (r) =>
        r.fulfill({ path: process.env.MIA_PANE_BUNDLE, contentType: 'text/javascript' }),
      );
    await p.goto(url.href);
    await p.waitForTimeout(1700);
    await p.addStyleTag({ content: '#harnessOnboarding,#harnessOnboardingOverlay{display:none!important}' });
    await p.evaluate(() => {
      if (document.querySelector('#localBrowserOverlay').hidden)
        document.querySelector('[data-tools-action="web-browser"]').click();
      window.readFrame = () => {
        const surface = document.querySelector('.remote-surface');
        const c = surface.querySelector('canvas');
        const w = Math.floor(surface.getBoundingClientRect().width);
        if (!c || Math.abs(c.width - w) > 1) return [w, c?.width || 0, false, false];
        const ctx = c.getContext('2d');
        const rgb = (x) => ctx.getImageData(x, 300, 1, 1).data.slice(0, 3).join();
        return [w, c.width, rgb(Math.floor(w / 2) + 5) === '17,213,155', rgb(w - 5) === '215,47,69'];
      };
      document.addEventListener(
        'click',
        () => {
          const start = performance.now();
          const frames = (window.framesSeen = []);
          function sample() {
            const t = Math.round(performance.now() - start);
            frames.push([t, ...window.readFrame()]);
            if (t < 450) requestAnimationFrame(sample);
          }
          requestAnimationFrame(sample);
        },
        true,
      );
    });
    await p.waitForFunction(() => window.readFrame().every(Boolean), null, { timeout: 7000 });
    const rows = [];
    for (let round = 0; round < 4; round++) {
      for (const side of ['left', 'right', 'left', 'right']) {
        const button = p.locator(side === 'left' ? '#localBrowserSidebarBtn' : '#localBrowserMiaToggle');
        const before = await p.evaluate(() => window.readFrame()[0]);
        await button.click();
        await p.waitForFunction(() => window.framesSeen?.at(-1)?.[0] >= 450);
        const frames = await p.evaluate(() => window.framesSeen);
        const width = frames.at(-1)[1];
        assert.notEqual(width, before);
        const lastBad = frames.findLastIndex(
          ([, w, c, center, edge]) => w !== width || Math.abs(c - width) > 1 || !center || !edge,
        );
        const ms = frames[lastBad + 1]?.[0] ?? null;
        if (round) rows.push({ side, action: width > before ? 'collapse' : 'expand', ms, frames });
      }
    }
    console.log(JSON.stringify(rows));
    if (rows.some((row) => row.ms === null)) process.exitCode = 1;
  } finally {
    await browser.close();
  }
}
run().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
