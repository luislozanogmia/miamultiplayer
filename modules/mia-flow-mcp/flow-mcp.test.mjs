import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createFlow, settings } from './flow-client.mjs';
import { createServer, TOOLS } from './server.mjs';

// A stand-in for Mia's conversation API that answers like the real routes.
function mia(script = {}) {
  const calls = [];
  const state = { events: [{ sequence: 7, senderType: 'agent', content: { text: 'An earlier answer.' } }], dispatches: [] };
  const fetch = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ path: pathname, method: init.method, headers: init.headers, body });
    const json = (status, data) => ({ status, json: async () => data });
    if (script.status) return json(script.status, script.data || {});
    if (pathname === '/api/conversations/ai-mode') return json(201, { conversation: { id: 'conv_flow' } });
    if (pathname.endsWith('/dispatches/active')) return json(200, { dispatches: state.dispatches });
    if (/\/dispatches\/[^/]+\/stop$/.test(pathname)) { state.dispatches = []; return json(200, {}); }
    if (pathname.endsWith('/events') && init.method === 'POST') { state.dispatches = [{ id: 'd1' }]; if (script.onSay) script.onSay(state, body); return json(201, {}); }
    if (pathname.endsWith('/events')) {
      if (searchParams.get('latest') === 'true') return json(200, { events: state.events.slice(-1) });
      const after = Number(searchParams.get('afterSequence'));
      return json(200, { events: state.events.filter((ev) => ev.sequence > after) });
    }
    return json(404, {});
  };
  return { fetch, calls, state };
}
const flowOn = (server, config) => createFlow({ fetch: server.fetch, sleep: async () => { if (server.tick) server.tick(); }, config: { url: 'http://mia.test', keyFile: '', workspace: 'solo', team: '', ...config } });

test('what is said goes to Mia in her Flow chat, and her answer comes back', async () => {
  const server = mia({ onSay: (state) => {
    state.events.push({ sequence: 8, senderType: 'user', content: { text: 'List my bots' } });
    state.events.push({ sequence: 9, senderType: 'agent', content: { text: 'Looking at your bots' }, metadata: { progress: true } });
  } });
  server.tick = () => { server.state.events.push({ sequence: 10, senderType: 'agent', content: { text: 'You have 16 bots.' } }); server.state.dispatches = []; server.tick = null; };
  const out = await flowOn(server).tell('List my bots', 30);
  assert.deepEqual(out, { mia_said: 'You have 16 bots.', steps: ['Looking at your bots'], needs_your_ok: [], still_working: false });
  const said = server.calls.find((call) => call.method === 'POST' && call.path === '/api/conversations/conv_flow/events');
  assert.equal(said.body.type, 'message');
  assert.equal(said.body.content.text, 'List my bots');
  assert.equal(said.headers['X-MiaOS-Workspace'], 'solo');
  assert.ok(!JSON.stringify(out).includes('An earlier answer'), 'only what came after is reported');
});

test('an approval is reported and left for the person', async () => {
  const server = mia({ onSay: (state) => state.events.push({ sequence: 8, senderType: 'agent', content: { text: '' }, metadata: { askBeforeDo: { id: 'q1', line: 'Send the email to Ana', summary: 'Subject: Hello', status: 'pending' } } }) });
  const out = await flowOn(server).tell('Email Ana', 30);
  assert.deepEqual(out.needs_your_ok, [{ what: 'Send the email to Ana', details: 'Subject: Hello' }]);
  assert.equal(out.still_working, true);
  assert.match(out.note, /Only the person can give it/);
  assert.ok(!server.calls.some((call) => call.path.includes('ask-before-do')), 'the connector never answers it');
  assert.deepEqual(TOOLS.map((tool) => tool.name), ['flow_tell', 'flow_check', 'flow_think', 'flow_request', 'flow_stop']);
});

test('stop tells Mia to stop each thing she is working on', async () => {
  const server = mia();
  server.state.dispatches = [{ id: 'd1' }, { id: 'd2' }];
  const out = await flowOn(server).stop();
  assert.equal(out.stopped, 2);
  assert.deepEqual(server.calls.filter((call) => call.path.endsWith('/stop')).map((call) => call.path),
    ['/api/conversations/conv_flow/dispatches/d1/stop', '/api/conversations/conv_flow/dispatches/d2/stop']);
});

test('the key is read from its file for each call and never shows in an answer', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mia-flow-')), 'key');
  fs.writeFileSync(file, 'mia_test_only\n', { mode: 0o600 });
  const server = mia();
  const out = await flowOn(server, { keyFile: file, team: 'hub_' + 'a'.repeat(32) }).check(0);
  assert.equal(server.calls[0].headers.Authorization, 'Bearer mia_test_only');
  assert.deepEqual(server.calls[0].body, { teamWorkspace: 'hub_' + 'a'.repeat(32) });
  assert.ok(!JSON.stringify(out).includes('mia_test_only'));
  await assert.rejects(flowOn(mia({ status: 401 })).check(0), /did not accept this sign-in/);
  await assert.rejects(flowOn(mia({ status: 302 })).check(0), /did not accept this sign-in/);
  await assert.rejects(flowOn(mia({ status: 403 })).check(0), /did not accept this sign-in/);
  await assert.rejects(flowOn(mia({ status: 403, data: { message: 'company membership is required' } })).check(0), /company membership is required/);
});

test('the server speaks MCP: initialize, list the tools, call one, report a failure as a tool error', async () => {
  const handle = createServer({ tell: async (text) => ({ mia_said: `Did: ${text}` }), check: async () => { throw new Error("Mia can't be reached."); }, stop: async () => ({}) });
  const start = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  assert.equal(start.result.protocolVersion, '2025-06-18');
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal((await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })).result.tools.length, 5);
  const called = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'flow_tell', arguments: { text: 'hello' } } });
  assert.deepEqual(JSON.parse(called.result.content[0].text), { mia_said: 'Did: hello' });
  const failed = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'flow_check', arguments: {} } });
  assert.equal(failed.result.isError, true);
  assert.equal(failed.result.content[0].text, "Mia can't be reached.");
});

test('its settings have their own names, so a machine that sets MIA_TEAM for something else does not change them', () => {
  assert.deepEqual(settings({ MIA_TEAM: 'mialabs', MIA_URL: 'http://other' }), { url: 'http://127.0.0.1:4870', keyFile: '', workspace: 'solo', team: '', ghostSocket: '' });
  assert.equal(settings({ MIA_FLOW_URL: 'http://mia.test/' }).url, 'http://mia.test');
});

test("as Mia's mind: her model call waits for the assistant, and the answer goes back as her move", async () => {
  const { createGhost } = await import('./ghost-model.mjs');
  const http = await import('node:http');
  const ghost = createGhost({ waitMs: 5000 });
  const model = http.createServer(ghost.modelDoor).listen(0, '127.0.0.1');
  const connector = http.createServer(ghost.connectorDoor).listen(0, '127.0.0.1');
  await Promise.all([new Promise((r) => model.on('listening', r)), new Promise((r) => connector.on('listening', r))]);
  const at = (server) => `http://127.0.0.1:${server.address().port}`;
  try {
    const list = await (await fetch(`${at(model)}/api/v1/models`)).json();
    assert.equal(list.models[0].key, 'assistant');
    // Mia's runtime asks for a thought and waits.
    const asked = fetch(`${at(model)}/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      model: 'assistant', messages: [{ role: 'system', content: 'You are Mia.' }, { role: 'user', content: 'List my bots.' }],
      tools: [{ type: 'function', function: { name: 'list_bots', parameters: {} } }] }) }).then((r) => r.json());
    const viaGhost = async (method, path, body) => {
      const answer = await fetch(`${at(connector)}${path}`, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
      return { status: answer.status, data: await answer.json() };
    };
    const flow = createFlow({ config: { url: 'http://mia.test', keyFile: '', workspace: 'solo', team: '' }, fetch: mia({ events: [] }).fetch, sleep: async () => {}, ghost: viaGhost });
    const first = await flow.check(2);
    assert.equal(first.your_move.mia_instructions, 'You are Mia.');
    assert.deepEqual(first.your_move.new, [{ from: 'user', text: 'List my bots.' }]);
    assert.deepEqual(first.your_move.tools, ['list_bots']);
    await flow.think({ id: first.your_move.id, say: 'Looking.', tool_calls: [{ name: 'list_bots', arguments: { all: true } }] }, 0);
    const got = await asked;
    assert.equal(got.choices[0].finish_reason, 'tool_calls');
    assert.equal(got.choices[0].message.content, 'Looking.');
    assert.equal(got.choices[0].message.tool_calls[0].function.name, 'list_bots');
    assert.equal(got.choices[0].message.tool_calls[0].function.arguments, '{"all":true}');
    await assert.rejects(flow.think({ id: first.your_move.id, say: 'again' }, 0), /no longer waiting/);
  } finally { model.close(); connector.close(); }
});
