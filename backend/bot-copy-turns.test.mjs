import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { MAX_COPIES, DEFAULT_COPIES, copiesAllowed, validCopies, copiesNote, createBotCopies } = require('./bot-copy-turns.js');
const { createGateState } = require('./ask-before-do.js');

// The bot's turn the way server.js registers it, with the real approval gate
// behind it. `call` is what the mia-copies plugin sends.
function chat({ max = 3, enabled = true, lines = ['[user] Research these 5 companies.'], summaries = {} } = {}) {
  const gate = createGateState();
  const copies = createBotCopies();
  const routes = copies.routes({ linkCopy: gate.linkCopy, unlinkCopy: gate.unlinkCopy, copyOf: gate.copyOf });
  const posted = [], activity = [], linked = [], unlinked = [], shown = [];
  const session = { sessionId: 'live', storedSessionId: 'stored' };
  gate.bindTurn(session, { scope: 'c1:bot', conversationId: 'c1', enabled, requester: 'a@example.com',
    present: async (request) => { shown.push(request); return async () => {}; } });
  const turn = {
    bot: { id: 'bot-1', name: 'Scout' }, max, instructions: 'You are Scout. Be brief.', lines,
    post: async (label, text, metadata) => { posted.push({ label, text, metadata }); summaries[metadata.copy.summaryId] = text; },
    activity: (label) => activity.push(label),
    onLinked: (child) => linked.push(child), onUnlinked: (child) => unlinked.push(child),
    findSummary: async (id) => summaries[id] || null,
  };
  copies.registerTurn(session, turn);
  const call = (route, body) => routes[`/copies/${route}`](body);
  const start = (tasks, sessionId = 'live') => call('start', { sessionId, tasks });
  return { gate, copies, session, turn, posted, activity, linked, unlinked, shown, call, start };
}
test('reader briefing and parent note explain capability limits and verification handback', async () => {
  const { start } = chat();
  const plan = await start([{ task: 'Inspect the source and suggest tests' }, { task: 'Apply requested fix', writer: true }]);
  const goal = plan.copies[0].goal;
  for (const tool of ['read_file', 'search_files', 'web_search', 'web_extract', 'vision_analyze', 'execute_code']) {
    assert.ok(goal.includes(tool), tool);
  }
  assert.match(goal, /cannot run terminal, shell, Git, tests/);
  assert.match(goal, /including read-only commands/);
  assert.match(goal, /Inherited instructions.*do not override this reader capability boundary/);
  assert.match(goal, /exact commands and remaining verification to the parent bot/);
  assert.match(goal, /parent bot, which must run them and finish verification/);
  assert.match(goal, /Do not retry through another tool or request approval/);
  assert.match(plan.copies[1].goal, /Never approve it yourself/);
  assert.doesNotMatch(plan.copies[1].goal, /You cannot run terminal/);
  assert.match(copiesNote(3), /final verification to yourself \(the parent\)/);
  assert.match(copiesNote(3), /not leave the whole job blocked/);
});

const three = [{ task: 'Research Acme' }, { task: 'Research Globex' }, { task: 'Research Initech' }];

test('a bot gets copies by its own number, or by name or id in the trial list, and no other way', () => {
  assert.equal(copiesAllowed({ id: 'b1', name: 'Scout' }, ''), DEFAULT_COPIES);
  assert.equal(copiesAllowed({ id: 'b1', name: 'Scout' }, 'Other, scout '), DEFAULT_COPIES);
  assert.equal(copiesAllowed({ id: 'b1', name: 'Scout' }, 'B1'), DEFAULT_COPIES);
  assert.equal(copiesAllowed({ id: 'b1', name: 'Scout', copies: 5 }, ''), 5);
  assert.equal(copiesAllowed({ id: 'b1', name: 'Scout', copies: 9 }, ''), 9);
  assert.equal(copiesAllowed({ id: 'b1', name: 'Scout', copies: 0 }, 'scout'), 0, 'a saved 0 turns copies off');
  assert.equal(copiesAllowed(null, 'scout'), 0);
  assert.equal(DEFAULT_COPIES, Number.MAX_SAFE_INTEGER);
  for (const ok of [undefined, null, 0, 3, 5, 6, 'unlimited']) assert.equal(validCopies(ok), true, String(ok));
  for (const bad of [-1, 1.5, '3', true, Infinity]) assert.equal(validCopies(bad), false, String(bad));
  assert.match(copiesNote(3), /up to 3 copies of yourself with fork_task/);
});

test('a start plans one copy per task from the bot as it is now', async () => {
  const { start, activity } = chat();
  const plan = await start(three);
  assert.equal(plan.ok, true);
  assert.match(plan.runId, /^run_[a-f0-9]{12}$/);
  assert.deepEqual(plan.copies.map((copy) => [copy.index, copy.label, copy.task, copy.correlationId]), [
    [0, 'Scout · copy B', 'Research Acme', `${plan.runId}-B`],
    [1, 'Scout · copy C', 'Research Globex', `${plan.runId}-C`],
    [2, 'Scout · copy D', 'Research Initech', `${plan.runId}-D`],
  ]);
  assert.match(plan.context, /The bot's instructions:\nYou are Scout\. Be brief\./);
  assert.match(plan.context, /\[user\] Research these 5 companies\./);
  const goal = plan.copies[0].goal;
  assert.match(goal, /You are copy B of Scout, one of 3 copies/);
  assert.match(goal, /Research Acme/);
  assert.match(goal, /Read, research and draft only/);
  assert.match(goal, /open your own tab in the bot's tab group/);
  assert.match(goal, /cannot ask the user anything, make copies, schedule anything or write the memory file/);
  assert.doesNotMatch(goal, /summary_id/);
  assert.ok(goal.length < 16000 && plan.context.length < 32000, 'fits what Hermes takes');
  assert.deepEqual(activity, ['Working with 3 copies']);
});

test('a start is refused for a bot without copies, for too many, and for a bad task list', async () => {
  assert.match((await chat({ max: 0 }).start(three)).message, /cannot make copies here/);
  assert.match((await chat().start(three, 'someone-else')).message, /cannot make copies here/);
  const { start } = chat();
  assert.match((await start([...three, { task: 'One more' }])).message, /at most 3 copies at once and you asked for 4/);
  assert.equal((await chat({ max: 5 }).start([...three, { task: 'Four' }, { task: 'Five' }])).copies.length, 5);
  assert.match((await start([])).message, /Give a list of tasks/);
  assert.match((await start('Research Acme')).message, /Give a list of tasks/);
  assert.match((await start([{ task: 'Research Acme' }, { task: '  ' }])).message, /Task 2 is empty/);
  assert.match((await start([{ task: 'x'.repeat(4001) }])).message, /Task 1 is too long/);
  assert.match((await start([{ task: 'Send it', writer: true }, { task: 'Post it', writer: true }])).message, /Only one copy may be the writer/);
  assert.equal((await start(three)).ok, true, 'a refused start leaves nothing behind');
});

test('a second start waits for the first run to finish', async () => {
  const { start, call } = chat();
  const first = await start(three);
  const again = await start([{ task: 'Research Hooli' }]);
  assert.equal(again.ok, false);
  assert.ok(again.message.includes(`fork_wait with run_id ${first.runId}`));
  for (const index of [0, 1, 2]) await call('done', { runId: first.runId, index, state: 'SUCCEEDED', summary: 'Done.' });
  assert.equal((await start([{ task: 'Research Hooli' }])).ok, true);
});

test('a copy is tied to its bot before it runs, reads and researches only, and cannot make copies', async () => {
  const { gate, start, call, linked, shown } = chat();
  const plan = await start(three);
  assert.deepEqual(call('linked', { runId: plan.runId, index: 0, childSessionId: 'child-b' }), { ok: true });
  assert.deepEqual(linked, ['child-b']);
  assert.deepEqual(call('linked', { runId: plan.runId, index: 0, childSessionId: 'child-x' }), { ok: false }, 'one session per copy');
  assert.deepEqual(call('linked', { runId: plan.runId, index: 1, childSessionId: 'child-b' }), { ok: false }, 'one copy per session');
  assert.deepEqual(call('linked', { runId: plan.runId, index: 1, childSessionId: 'live' }), { ok: false }, 'the bot is never a copy');
  assert.deepEqual(call('linked', { runId: 'run_000000000000', index: 0, childSessionId: 'child-y' }), { ok: false });
  const blocked = gate.decide({ sessionId: 'child-b', summary: 'send the email', fingerprint: 'f1' });
  assert.equal(blocked.allow, false);
  assert.match(blocked.message, /A copy does not do this/);
  assert.doesNotMatch(blocked.message, /request_id/, 'a copy that is not the writer has nothing to ask with');
  assert.equal(await gate.authorizeBrowser({ sessionId: 'child-b', summary: 'click Send' }), false);
  assert.equal(shown.length, 0);
  assert.match((await start([{ task: 'More' }], 'child-b')).message, /A copy cannot make copies/);
});

test('a copy stays read-only when the bot has ask-before-do off', async () => {
  const { gate, start, call } = chat({ enabled: false });
  const plan = await start([{ task: 'Research Acme' }, { task: 'Send the note the user asked for', writer: true }]);
  call('linked', { runId: plan.runId, index: 0, childSessionId: 'child-b' });
  call('linked', { runId: plan.runId, index: 1, childSessionId: 'child-c' });
  assert.equal(gate.decide({ sessionId: 'child-b', summary: 'send the email', fingerprint: 'f1' }).allow, false);
  assert.equal(gate.decide({ sessionId: 'child-c', summary: 'send the note', fingerprint: 'f2' }).allow, true, 'the writer follows the bot\'s setting');
  assert.equal(gate.decide({ sessionId: 'live', summary: 'send the email', fingerprint: 'f1' }).allow, true);
});

test('only the writer copy may ask, the user answers in the bot\'s chat, and the copy never answers itself', async () => {
  const { gate, start, call, shown } = chat();
  const plan = await start([{ task: 'Research Acme' }, { task: 'Send the note the user asked for', writer: true }]);
  assert.match(plan.copies[1].goal, /You are the one copy that carries out the outside action/);
  assert.match(plan.copies[1].goal, /Never approve it yourself/);
  call('linked', { runId: plan.runId, index: 1, childSessionId: 'child-c' });
  const send = () => gate.decide({ sessionId: 'child-c', summary: 'send the note', fingerprint: 'f2' });
  const blocked = send();
  assert.equal(blocked.allow, false);
  const requestId = /request_id "([^"]+)"/.exec(blocked.message)[1];
  assert.equal(send().allow, false, 'trying again does not release it');
  const answer = gate.requestApproval({ requestId });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(shown.length, 1, 'the card is shown where the bot\'s cards are shown');
  assert.equal(shown[0].summary, 'send the note');
  assert.equal(gate.answer({ id: shown[0].id, requester: 'someone-else@example.com', approved: true }), 'forbidden');
  assert.equal(send().allow, false);
  gate.answer({ id: shown[0].id, requester: 'a@example.com', approved: true });
  assert.equal((await answer).approved, true);
  assert.equal(send().allow, true);
  assert.equal(send().allow, false, 'the yes is used once');
});

test('a finished copy\'s summary is kept once as a message in the bot\'s chat and the copy is let go', async () => {
  const { gate, start, call, posted, activity } = chat();
  const plan = await start(three);
  call('linked', { runId: plan.runId, index: 0, childSessionId: 'child-b' });
  const done = await call('done', { runId: plan.runId, index: 0, state: 'SUCCEEDED', summary: ' Acme makes anvils. ' });
  assert.equal(done.ok, true);
  assert.match(done.summaryId, /^sum_[a-f0-9]{12}$/);
  assert.deepEqual(posted, [{ label: 'Scout · copy B', text: 'Acme makes anvils.',
    metadata: { copy: { runId: plan.runId, name: 'Scout-B', letter: 'B', summaryId: done.summaryId, task: 'Research Acme', state: 'succeeded' } } }]);
  assert.deepEqual(await call('done', { runId: plan.runId, index: 0, state: 'SUCCEEDED', summary: 'Again' }), done);
  assert.equal(posted.length, 1);
  assert.equal(gate.copyOf('child-b'), null);
  assert.match(gate.decide({ sessionId: 'child-b', summary: 'send', fingerprint: 'f' }).message, /Nobody can approve this here/);
  await call('done', { runId: plan.runId, index: 1, state: 'FAILED', summary: 'The site was down.' });
  await call('done', { runId: plan.runId, index: 2, state: 'CANCELLED', summary: '' });
  assert.equal(posted[1].text, 'This copy did not finish its part:\n\nThe site was down.');
  assert.equal(posted[1].metadata.copy.state, 'failed');
  assert.equal(posted[2].text, 'This copy did not finish its part.');
  assert.equal(posted[2].metadata.copy.state, 'cancelled');
  assert.deepEqual(activity, ['Working with 3 copies', 'Copy 1 of 3 finished', 'Copy 2 of 3 finished', 'Copy 3 of 3 finished']);
  assert.deepEqual(await call('done', { runId: plan.runId, index: 7, state: 'SUCCEEDED', summary: 'x' }), { ok: false });
});

test('a summary that could not be posted is reported as not saved', async () => {
  const context = chat();
  context.turn.post = async () => { throw new Error('offline'); };
  const plan = await context.start([{ task: 'Research Acme' }]);
  assert.deepEqual(await context.call('done', { runId: plan.runId, index: 0, state: 'SUCCEEDED', summary: 'x' }), { ok: false });
});

test('picking up earlier work starts a new copy that is pointed at the old summary', async () => {
  const { start, call } = chat();
  const first = await start([{ task: 'Research Acme' }]);
  const { summaryId } = await call('done', { runId: first.runId, index: 0, state: 'SUCCEEDED', summary: 'Acme makes anvils.' });
  const next = await start([{ task: 'Now find Acme\'s prices', summary_id: summaryId }]);
  assert.equal(next.ok, true);
  assert.notEqual(next.runId, first.runId, 'a new run, not the old copy');
  assert.ok(next.copies[0].goal.includes(`You can get your summary of the last run here: summary_id ${summaryId}`));
  await call('done', { runId: next.runId, index: 0, state: 'SUCCEEDED', summary: 'Priced.' });
  assert.match((await start([{ task: 'More', summary_id: 'sum_000000000000' }])).message, /There is no summary sum_000000000000 in this chat/);
  assert.match((await start([{ task: 'More', summary_id: '../../etc' }])).message, /not from this chat/);
});

test('the bot and its copies read a summary by id and earlier conversation by part', async () => {
  const lines = Array.from({ length: 900 }, (_, index) => `[user] line ${index} ${'x'.repeat(80)}`);
  const { start, call } = chat({ lines });
  const plan = await start([{ task: 'Research Acme' }, { task: 'Research Globex' }]);
  assert.match(plan.context, /earlier parts are left out; read them with copies_read, conversation_part 1 to 4/);
  assert.match(plan.context, /\[The start is cut\.\]/);
  assert.ok(plan.context.endsWith(lines[899]), 'the newest lines are kept');
  assert.ok(plan.context.length <= 30000);
  call('linked', { runId: plan.runId, index: 1, childSessionId: 'child-c' });
  const part = await call('read', { sessionId: 'child-c', conversationPart: 1 });
  assert.deepEqual([part.ok, part.part, part.parts, part.text.length], [true, 1, 4, 24000]);
  assert.ok(part.text.startsWith(lines[0]));
  assert.match((await call('read', { sessionId: 'child-c', conversationPart: 5 })).message, /has 4 parts/);
  const { summaryId } = await call('done', { runId: plan.runId, index: 0, state: 'SUCCEEDED', summary: 'Acme makes anvils.' });
  assert.deepEqual(await call('read', { sessionId: 'live', summaryId }), { ok: true, summary_id: summaryId, text: 'Acme makes anvils.' });
  assert.equal((await call('read', { sessionId: 'child-c', summaryId })).text, 'Acme makes anvils.');
  assert.equal((await call('read', { sessionId: 'live', summaryId: 'sum_000000000000' })).ok, false);
  assert.match((await call('read', { sessionId: 'stranger', summaryId })).message, /Nothing can be read from here/);
});

test('the end of the bot\'s turn lets every copy go', async () => {
  const { gate, copies, session, start, call, unlinked } = chat();
  const plan = await start(three);
  call('linked', { runId: plan.runId, index: 0, childSessionId: 'child-b' });
  copies.endTurn(session);
  assert.deepEqual(unlinked, ['child-b']);
  assert.equal(gate.copyOf('child-b'), null);
  assert.deepEqual(await call('done', { runId: plan.runId, index: 0, state: 'SUCCEEDED', summary: 'late' }), { ok: false });
  assert.match((await start(three)).message, /cannot make copies here/);
});

test('default-enabled copies have no five-copy ceiling and unique labels beyond Z', async () => {
  const max = copiesAllowed({id:'old-bot'});
  const plan = await chat({max}).start(Array.from({length:30}, (_, i) => ({task:`Research ${i}`})));
  assert.equal(plan.ok, true);
  assert.equal(new Set(plan.copies.map(c => c.label)).size, 30);
  assert.match(plan.copies[25].label, /copy AA$/);
  assert.equal(copiesAllowed({copies:'unlimited'}), max);
  assert.equal(copiesAllowed({copies:0}), 0);
  assert.match(copiesNote(max), /no configured concurrency cap/);
});
