'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServer } = require('./server.cjs');
const root = path.resolve(__dirname, '../..');

test(
  'local Chrome exercises search, real suite execution, history and mobile layout',
  { skip: process.env.MIA_LAB_UI_TEST !== '1', timeout: 60000 },
  async (t) => {
    const { chromium } = require(
      require.resolve('playwright-core', { paths: [path.join(root, 'lab/suites/browser')] }),
    );
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-lab-ui-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const { server } = createServer({ root, stateDir: dir });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const browser = await chromium.launch({
      channel: 'chrome',
      chromiumSandbox: true,
      args: ['--disable-gpu'],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1440, height: 960 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const origin = 'http://127.0.0.1:' + server.address().port;
    await page.goto(origin);
    await page.click('nav a[href="#all"]');
    await page.fill('#find', 'wheel.test.cjs');
    await page.click('#suiteTable [data-suite="browser-contracts"]');
    await page.click('#modal [data-start="browser-contracts"]');
    await page.waitForSelector('#suiteTable .passed');
    await page.click('nav a[href="#regression"]');
    await page.click('table [data-run]');
    await page.waitForSelector('#output pre');
    assert.match(await page.innerText('#output'), /# fail 0/);
    await page.click('#close');
    await page.click('nav a[href="#browser"]');
    if ((await page.request.get(origin + '/api/lab/frames')).ok()) {
      await page.click('[data-view=animation]');
      assert.equal(await page.locator('[data-frame]').count(), 180);
      await page.click('[data-frame="9"]');
      assert.match(await page.innerText('.readout'), /Frame 10 /);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.click('nav a[href="#overview"]');
    await page.waitForSelector('.charts');
    assert.equal(await page.evaluate(() => document.body.scrollWidth), 390);
    assert.deepEqual(errors, []);
  },
);
