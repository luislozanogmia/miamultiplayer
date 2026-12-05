import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import express from 'express';
import Database from 'better-sqlite3';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { createBotCopies } = require('./bot-copy-turns');
const { createConversationRepository } = require('./conversation-repository');
const { createConversationAuthorization } = require('./conversation-authorization');
const { createConversationService } = require('./conversation-service');
const { createConversationRouter } = require('./conversation-router');

function fixture(options) {
  const copies = createBotCopies(options);
  const routes = copies.routes({ linkCopy: () => true, unlinkCopy: () => {}, copyOf: () => null });
  const session = { sessionId: 'parent-private', storedSessionId: 'stored-private' };
  const turn = { companyId: 'company', conversationId: 'chat', dispatchId: 'dispatch',
    bot: { id: 'bot', name: 'Scout' }, max: 1000, instructions: 'HIDDEN CONTEXT', lines: ['PRIVATE HISTORY'],
    post: async () => {}, findSummary: async () => null };
  copies.registerTurn(session, turn);
  const scope = { companyId: 'company', conversationId: 'chat' };
  return { copies, session, turn, scope, list: () => copies.list(scope),
    start: (tasks) => routes['/copies/start']({ sessionId: session.sessionId, tasks }),
    linked: (runId, index) => routes['/copies/linked']({ runId, index, childSessionId: `private-child-${index}` }),
    done: (runId, index, state) => routes['/copies/done']({ runId, index, state, summary: 'PRIVATE SUMMARY' }) };
}

test('native status exposes genuine lifecycle, exact scope and a detached safe snapshot', async () => {
  let clock = 1000;
  const f = fixture({ now: () => clock });
  const plan = await f.start([{ task: 'Inspect source\nHIDDEN FULL PROMPT' }, { task: 'Test' }]);
  let rows = f.list();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { id: `${plan.runId}-B`, runId: plan.runId, dispatchId: 'dispatch',
    botId: 'bot', botName: 'Scout', number: 1, letter: 'B', taskPreview: 'Inspect source',
    state: 'starting', createdAt: 1000, updatedAt: 1000, startedAt: null, endedAt: null });
  rows[0].state = 'fake';
  assert.equal(f.list()[0].state, 'starting');
  assert.deepEqual(f.copies.list({ ...f.scope, companyId: 'other' }), []);
  assert.deepEqual(f.copies.list({ ...f.scope, conversationId: 'other' }), []);
  assert.deepEqual(f.copies.list({}), []);
  clock = 2000;
  f.linked(plan.runId, 0);
  assert.equal(f.list()[0].state, 'working');
  assert.equal(f.list()[0].startedAt, 2000);
  clock = 3000;
  await f.done(plan.runId, 0, 'succeeded');
  f.copies.endTurn(f.session);
  rows = f.list();
  assert.deepEqual(rows.map((r) => r.state), ['succeeded', 'interrupted']);
  assert.ok(rows.every((r) => r.endedAt === 3000));
  assert.doesNotMatch(JSON.stringify(rows), /HIDDEN|PRIVATE|private|session|summary|progress|percentage/);
  assert.equal((await f.done(plan.runId, 1, 'succeeded')).ok, false, 'late completion cannot revive an ended turn');
  assert.deepEqual(f.list(), rows, 'GET replay survives closing and reopening without mutation');
});

test('parent end during asynchronous start cannot leave a ghost active copy', async () => {
  const f = fixture();
  let resolve;
  f.turn.findSummary = () => new Promise((done) => { resolve = done; });
  const pending = f.start([{ task: 'Continue work', summary_id: 'sum_012345abcdef' }]);
  f.copies.endTurn(f.session);
  resolve('Earlier summary');
  assert.equal((await pending).ok, false);
  assert.deepEqual(f.list(), []);
});

test('terminal states survive turn end and terminal retention is bounded by count and age', async () => {
  let clock = 1000;
  const f = fixture({ now: () => clock, recentLimit: 3, recentMs: 100 });
  const plan = await f.start(['succeeded', 'failed', 'cancelled', 'interrupted'].map((task) => ({ task })));
  for (const [index, state] of ['succeeded', 'failed', 'cancelled', 'interrupted'].entries()) {
    clock += 1;
    await f.done(plan.runId, index, state);
  }
  f.copies.endTurn(f.session);
  assert.equal(f.list().length, 3);
  assert.deepEqual(f.list().map((r) => r.state), ['failed', 'cancelled', 'interrupted']);
  clock = 1200;
  assert.deepEqual(f.list(), []);
});

test('previews omit common credentials, local paths, addresses and second-line context', async () => {
  const f = fixture();
  await f.start([{ task: 'Inspect /private/work/file token=secretvalue user@example.com https://example.com/?token=hidden\nSECRET' }]);
  const preview = f.list()[0].taskPreview;
  assert.doesNotMatch(preview, /secretvalue|example.com|private\/work|hidden|SECRET/);
  assert.ok(preview.length <= 120);
});

test('native HTTP status route uses real conversation authorization before querying status', async () => {
  const db = new Database(':memory:');
  const repository = createConversationRepository(db);
  const authorization = createConversationAuthorization(repository);
  const service = createConversationService({ repository, authorization });
  const alice = { companyId: 'company', principalId: 'alice', principalType: 'user' };
  const principals = { alice, bob: { ...alice, principalId: 'bob' }, other: { ...alice, companyId: 'other' } };
  const conversation = service.createConversation({ companyId: alice.companyId, principal: alice, type: 'bot', name: 'Test' });
  const otherConversation = service.createConversation({ companyId: alice.companyId, principal: alice, type: 'bot', name: 'Other' });
  const f = fixture();
  f.copies.endTurn(f.session);
  f.turn.conversationId = conversation.id;
  f.copies.registerTurn(f.session, f.turn);
  const plan = await f.start([{ task: 'Inspect source' }]);
  let reads = 0;
  const app = express();
  app.use('/api', createConversationRouter({ service,
    resolvePrincipal: (req) => principals[req.headers['x-principal']] || null,
    listCopies: (scope) => { reads++; return f.copies.list(scope); } }));
  const server = http.createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const get = async (id, principal = 'alice', suffix = '') => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/conversations/${id}/copies${suffix}`, { headers: { 'x-principal': principal } });
    return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
  };
  try {
    let result = await get(conversation.id);
    assert.equal(result.status, 200);
    assert.equal(result.cache, 'no-store');
    assert.equal(result.body.activeCount, 1);
    assert.equal(result.body.copies[0].runId, plan.runId);
    assert.equal((await get(otherConversation.id)).body.copies.length, 0);
    const before = reads;
    assert.equal((await get(conversation.id, 'bob')).status, 403);
    assert.equal((await get(conversation.id, 'other')).status, 403);
    assert.equal((await get(conversation.id, 'unknown')).status, 401);
    assert.equal(reads, before, 'unauthorized requests never query status');
    result = await get(otherConversation.id, 'alice', `?companyId=company&conversationId=${conversation.id}&sessionId=parent-private`);
    assert.deepEqual(result.body, { copies: [], activeCount: 0 }, 'client scope overrides are ignored');
    f.copies.endTurn(f.session);
    result = await get(conversation.id);
    assert.equal(result.body.activeCount, 0);
    assert.equal(result.body.copies[0].state, 'interrupted');
  } finally {
    server.close();
    await once(server, 'close');
    db.close();
  }
});
