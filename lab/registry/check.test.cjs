const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { inspect, check } = require('./check.cjs');
const root = path.resolve(__dirname, '../..');
test('every test in the checkout has exactly one lab owner', () => {
  const local = check(root, path.join(root, 'missing-sdk'));
  assert.ok(local > 0);
  assert.ok(check(root) >= local);
});
test('new, duplicate and deleted files fail the registry check', () => {
  const file = 'lab/registry/check.test.cjs';
  const fixture = { id: 'a', base: root, files: [file, 'missing.test.cjs'] };
  const errors = inspect(root, [file, 'new.test.cjs'], [fixture, { ...fixture, id: 'b', files: [file] }]);
  assert.match(errors.join('\n'), /Duplicate lab\/registry/);
  assert.ok(errors.includes('Unregistered new.test.cjs'));
  assert.ok(errors.includes('Missing missing.test.cjs in a'));
});

const { extraSuites } = require('./inventory.cjs');
test('discovered tests never grant execution, and registered files are counted once', () => {
  const extras = extraSuites({
    root,
    sdkRoot: root,
    suites: [{ base: root, files: ['lab/server/dashboard.test.cjs'] }],
  });
  assert.ok(extras.length);
  assert.ok(extras.every((s) => s.runnable === false && !s.command));
  const files = extras.flatMap((s) => s.files);
  assert.equal(files.length, new Set(files).size);
  assert(!files.includes('lab/server/dashboard.test.cjs'));
});

test('delegation selects only known installed SDK tests and gates the local worker', (t) => {
  const fs = require('node:fs');
  const { discover } = require('./manifest.cjs');
  const sdkRoot = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'lab-registry-'));
  t.after(() => fs.rmSync(sdkRoot, { recursive: true, force: true }));
  const dir = path.join(sdkRoot, 'mia_platform_sdk/delegation/test');
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['contract', 'unknown']) fs.writeFileSync(path.join(dir, name + '.test.mjs'), '');
  const suites = discover({ root, sdkRoot }).filter((s) => s.id.startsWith('sdk-delegation-'));
  assert.deepEqual(suites.filter((s) => s.runnable).map((s) => s.id), ['sdk-delegation-contract']);
  assert.equal(suites.find((s) => s.id === 'sdk-delegation-roundtrip').status, 'blocked');
});
