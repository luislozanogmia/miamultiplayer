import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
const require = createRequire(import.meta.url);
const repeats = require('./chat-repeats.js');
const source = fs.readFileSync(new URL('./app.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('./index.html', import.meta.url), 'utf8');

const bot = (id, body, ts, more) => ({id, sender: 'dev-bot', body, ts, ...more});

test('the same bot message in a row is kept once, as its newest copy', () => {
  const list = [bot('a', 'Could not  complete.', 1), bot('b', 'Could not complete.', 2), bot('c', 'Could not complete.\n', 3)];
  const out = repeats.groupRepeats(list);
  assert.equal(out.length, 1);
  assert.equal(out[0].id, 'c');
  assert.equal(out[0].repeats, 3);
  assert.equal(out[0].repeatsSince, 1);
  assert.equal(repeats.noteText(out[0], 'Dec 10'), 'Said 3 times since Dec 10');
  assert.equal(list[2].repeats, undefined, 'the stored message is left as it was');
});

test('different words, another sender or a message in between ends the run', () => {
  const out = repeats.groupRepeats([
    bot('a', 'Failed.', 1), bot('b', 'Failed.', 2), {id: 'me', sender: 'luis', body: 'Failed.', ts: 3},
    bot('c', 'Failed.', 4), bot('d', 'Done.', 5), {id: 'e', sender: 'admin-bot', body: 'Done.', ts: 6},
  ]);
  assert.deepEqual(out.map((m) => [m.id, m.repeats || 1]), [['b', 2], ['me', 1], ['c', 1], ['d', 1], ['e', 1]]);
  assert.equal(repeats.noteText(out[2]), '');
});

test('a message that may not fold is always shown', () => {
  const out = repeats.groupRepeats([bot('a', 'Here.', 1, {file: true}), bot('b', 'Here.', 2, {file: true}), bot('c', 'Here.', 3)],
    {canFold: (m) => !m.file});
  assert.deepEqual(out.map((m) => m.id), ['a', 'b', 'c']);
});

test('the chat folds repeats of plain bot messages only', () => {
  assert.match(html, /<script src="chat-repeats\.js[^"]*"><\/script>/);
  assert.match(source, /MiaChatRepeats\.groupRepeats\(mainMessages, \{canFold: function\(m\)\{\s*return !m\.system && !m\.steps && !m\.siteNotices && !m\.deleted && !m\.pending && !isHumanSender\(m\.sender\)\s*&& !chatMessageHasAttachments\(m\) && !chatMessageHasThread\(state, m\) && !m\.botMcpSuggestion;/);
});
