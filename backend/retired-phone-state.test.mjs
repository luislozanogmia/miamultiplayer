import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { removeRetiredPhoneState } = require('./retired-phone-state.js');

test('startup removes only the retired phone secret entry', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mia-retired-phone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = join(dir, 'remote-link.json'), other = join(dir, 'other.json');
  writeFileSync(old, 'old-pairing-secret');
  writeFileSync(other, 'keep');
  assert.equal(removeRetiredPhoneState(dir), true);
  assert.equal(existsSync(old), false);
  assert.equal(readFileSync(other, 'utf8'), 'keep');
  assert.equal(removeRetiredPhoneState(dir), true, 'repeated startup is safe');
});

test('a symbolic link is unlinked without touching its target; a directory is left alone', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mia-retired-phone-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const target = join(dir, 'keep.json'), old = join(dir, 'remote-link.json');
  writeFileSync(target, 'keep');
  symlinkSync(target, old);
  assert.equal(removeRetiredPhoneState(dir), true);
  assert.equal(readFileSync(target, 'utf8'), 'keep');
  mkdirSync(old);
  assert.equal(removeRetiredPhoneState(dir), false);
  assert.equal(existsSync(old), true);
});
