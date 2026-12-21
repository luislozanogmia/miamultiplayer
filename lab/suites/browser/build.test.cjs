const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');

test('the checked-in Mia client is exactly the bundle the lab builds', (t) => {
  const temp = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'viewer-'));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const file = path.join(temp, 'client.js');
  execFileSync(process.execPath, ['build.cjs'], {
    cwd: __dirname,
    env: { ...process.env, MIA_BROWSER_OUTPUT: file },
  });
  assert.ok(
    fs.readFileSync(file).equals(fs.readFileSync(path.join(__dirname, '../../../frontend/browser-display.js'))),
    'Rebuild the shipped client with node build.cjs',
  );
});
