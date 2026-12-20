import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);
const read = name => readFileSync(new URL(name, root), 'utf8');

test('desktop UI and local backend no longer expose phone pairing', () => {
  for (const name of ['frontend/remote-link-core.js', 'frontend/remote-link-host.js',
    'frontend/remote-link-phone.js', 'backend/remote-link.js', 'scripts/build_phone_page.mjs']) {
    assert.equal(existsSync(new URL(name, root)), false, name);
  }
  assert.doesNotMatch(read('frontend/index.html'), /remote-link-(?:core|host)\.js/);
  assert.doesNotMatch(read('frontend/ai-mode.js'), /Connect a phone|phonePair|MiaRemoteHost|miamultiplayer\.com\/phone\//);
  assert.doesNotMatch(read('backend/server.js'), /\/api\/remote-link\/state|require\(['"]\.\/remote-link['"]\)/);
  assert.match(read('backend/server.js'), /removeRetiredPhoneState/);
  assert.doesNotMatch(read('backend/hub-client.js'), /HUB_REMOTE|\/v1\/remote\/hosts/);
});
