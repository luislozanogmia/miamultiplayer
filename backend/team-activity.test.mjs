import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const express = require('express');
const { createTeamActivity, teamLog } = require('./team-activity.js');
const { createAskBeforeDoGate } = require('./ask-before-do.js');

async function listening(t) {
  const dir = fs.mkdtempSync('/tmp/mia-log-');
  const got = [];
  const server = http.createServer((req, res) => {
    let text = '';
    req.on('data', (chunk) => { text += chunk; });
    req.on('end', () => { got.push([req.url, JSON.parse(text)]); res.end('{}'); });
  });
  await new Promise((resolve) => server.listen(path.join(dir, '_activity.sock'), resolve));
  t.after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { dir, got };
}
const said = (res) => { const value = res.headers.get('x-mia-activity'); return value && JSON.parse(Buffer.from(value, 'base64url')); };

test('away from a team machine nothing is logged', () => {
  assert.equal(teamLog({}), null);
  assert.equal(teamLog({ MIA_SHARED_TEAM: '1' }), null);
  let passed = false;
  const res = {};
  createTeamActivity({ log: null }).note({ method: 'POST', path: '/api/keys' }, res, () => { passed = true; });
  assert.equal(passed, true);
  assert.equal(res.json, undefined);
});

test('an answer says what the request did, never a key or a subject', async (t) => {
  const { dir } = await listening(t);
  const activity = createTeamActivity({ log: teamLog({ MIA_SHARED_TEAM: '1', MIA_APP_LINKS: dir }),
    look: { approval: () => 'Send an email "Private subject" to b@team.test with Gmail', bot: () => ({ name: 'Scout', status: 'running', model: 'm' }) } });
  const app = express().use(express.json()).use(activity.note);
  app.post('/api/ask-before-do/:id', (req, res) => res.json({ ok: true }));
  app.post('/api/keys', (req, res) => res.status(201).json({ key: 'mia_secret', prefix: 'mia_secr', name: 'laptop' }));
  app.put('/api/bots/:id', (req, res) => res.json({ bot: { name: 'Scout', ...req.body } }));
  const server = app.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await new Promise((resolve) => server.once('listening', resolve));
  const call = async (method, where, body) => said(await fetch(`http://127.0.0.1:${server.address().port}${where}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }));
  assert.deepEqual(await call('POST', '/api/ask-before-do/a1', { approved: true }), [{ type: 'approval', what: 'Said yes to Mia', thing: 'Send an email to b@team.test with Gmail' }]);
  assert.deepEqual(await call('POST', '/api/keys', {}), [{ type: 'connection', what: 'Made a key for Mia', thing: 'laptop' }]);
  assert.deepEqual(await call('PUT', '/api/bots/b1', { status: 'draft', model: 'm' }), [{ type: 'bot', what: 'Changed a bot\'s status', thing: 'Scout', before: 'on', after: 'draft' }]);
  assert.equal(await call('PUT', '/api/bots/b1', { status: 'running', model: 'm' }), null);
});

test('what left the team is logged under the turn it was for, without its text; a later call has no name', async (t) => {
  const { dir, got } = await listening(t);
  const activity = createTeamActivity({ log: teamLog({ MIA_SHARED_TEAM: '1', MIA_APP_LINKS: dir }), connections: () => [{ server: 'google', name: 'Google' }] });
  const sent = { sessionId: 'stored', tool: 'mcp_google_gmail_send', category: 'send', ok: true,
    summary: 'mcp_google_gmail_send {"to":"b@client.test","subject":"Private subject","body":"private words"}' };
  activity.startTurn({ sessionId: 'live', storedSessionId: 'stored' }, { person: 'ana@team.test' });
  activity.ran(sent);
  activity.ran({ ...sent, tool: 'mcp_t_outreach_set_status' });
  activity.endTurn('live');
  activity.ran({ ...sent, tool: 'terminal', summary: 'curl -d private https://client.test/x?token=1' });
  await activity.idle();
  assert.deepEqual(got.filter(([where]) => where === '/turn').map(([, body]) => body), [
    { session: 'live', person: 'ana@team.test' }, { session: 'stored', person: 'ana@team.test' }, { session: 'live', person: null }, { session: 'stored', person: null }]);
  const entries = got.filter(([where]) => where === '/entries').flatMap(([, body]) => body.entries);
  assert.deepEqual(entries.map(({ type, person, what }) => [type, person, what]), [
    ['connection', 'ana@team.test', 'Used a connected app'],
    ['sent', 'ana@team.test', 'Send an email to b@client.test with Gmail'],
    ['sent', undefined, 'Send data to client.test']]);
  assert.doesNotMatch(JSON.stringify(got), /[Pp]rivate|token/);
});

test('the plugin reports a gated call that ran, and not one that was blocked', async (t) => {
  const heard = [];
  const gate = await createAskBeforeDoGate({ ran: (call) => heard.push(call) });
  t.after(() => gate.stop());
  const pluginDir = path.join(path.dirname(new URL(import.meta.url).pathname), 'hermes-plugins', 'mia-ask-before-do');
  const script = `
import sys; sys.path.insert(0, sys.argv[1]); sys.dont_write_bytecode = True
import importlib.util
spec = importlib.util.spec_from_file_location("gate", sys.argv[1] + "/__init__.py"); gate = importlib.util.module_from_spec(spec); spec.loader.exec_module(gate)
for status in ("blocked", "ok", "error"):
    gate._on_post_tool_call("terminal", {"command": "git push origin main"}, "{}", session_id="s", status=status)
gate._on_post_tool_call("read_file", {"path": "a.txt"}, "{}", session_id="s")
`;
  await promisify(execFile)('python3', ['-c', script, pluginDir], { env: { ...process.env, MIA_ASK_BEFORE_DO_URL: gate.url, GATEWAY_RELAY_MIA_ASK_BEFORE_DO_TOKEN: gate.token } });
  assert.deepEqual(heard.map(({ tool, category, ok }) => [tool, category, ok]), [['terminal', 'publish', true], ['terminal', 'publish', false]]);
});
