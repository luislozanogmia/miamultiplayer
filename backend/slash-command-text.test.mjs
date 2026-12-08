import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseSlashCommandText } = require('./slash-command-text.js');

test('a command reads the same with or without tags before it', () => {
  assert.deepEqual(parseSlashCommandText('/goal ship it'), { tags: '', name: 'goal', arg: 'ship it' });
  assert.deepEqual(parseSlashCommandText('@Writer @Research Bot /goal ship it'), { tags: '@Writer @Research Bot', name: 'goal', arg: 'ship it' });
  assert.deepEqual(parseSlashCommandText('@Mia /compact'), { tags: '@Mia', name: 'compact', arg: '' });
});

test('anything else stays a message', () => {
  assert.equal(parseSlashCommandText('please @Writer /goal ship it'), null);
  assert.equal(parseSlashCommandText('/goalie'), null);
  assert.equal(parseSlashCommandText('/Users/me/notes.txt'), null);
  // Bot names can have spaces, so the words between a tag and the command
  // belong to the tags; routing reads only the names it knows there.
  assert.equal(parseSlashCommandText('@Writer see /goal').tags, '@Writer see');
});
