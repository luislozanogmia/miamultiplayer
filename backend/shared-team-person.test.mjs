import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import http from 'node:http';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

// The team's shared Mia (MIA_SHARED_TEAM=1) keeps each chat by the member the
// front door names in X-Mia-Person. Any other Mia ignores the header. Both
// runs below use one data folder: the chat made first is from before.

const BACKEND_DIR = path.dirname(new URL(import.meta.url).pathname);
const ANA = 'ana@team.test';
const BO = 'bo@team.test';
let root;
let before;

async function freePort() {
  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise((resolve) => listener.close(resolve));
  return port;
}

async function startMia(t, shared) {
  const port = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server.js'], {
    cwd: BACKEND_DIR,
    env: {
      ...process.env,
      HOME: root,
      PORT: String(port),
      MIAOS_BIND_HOST: '127.0.0.1',
      DB_PATH: path.join(root, 'mia.db'),
      DATA_DIR: root,
      MIAOS_ENV_FILE: path.join(root, 'missing.env'),
      HERMES_HOME: path.join(root, 'hermes'),
      HERMES_BIN: '/usr/bin/false',
      MIAOS_HERMES_BIN: '/usr/bin/false',
      MIAOS_HERMES_GATEWAY_URL: `ws://127.0.0.1:${await freePort()}/api/ws`,
      MIAOS_HERMES_GATEWAY_TOKEN: 'fixture-only-token',
      MIAOS_WORKSPACE_DIR: path.join(root, 'workspace'),
      MIAOS_AUTOMATION_ARTIFACT_DIR: path.join(root, 'artifacts'),
      MIAOS_ATTACHMENT_DIR: path.join(root, 'attachments'),
      MIAOS_NO_AUTH: '1',
      MIAOS_LOCAL_PROFILE: '1',
      MIAOS_CLERK_AUTH: '0',
      GOOGLE_REDIRECT_URI: `${origin}/api/connections/google/callback`,
      MIA_SHARED_TEAM: shared ? '1' : '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  t.after(async () => {
    if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); }
  });
  for (let i = 0; i < 200 && !logs.includes(`listening on port ${port}\n`); i += 1) {
    assert.equal(child.exitCode, null, logs);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok((await fetch(`${origin}/healthz`)).ok, logs);
  const as = (person) => async (method, route, body) => {
    const response = await fetch(`${origin}/api${route}`, {
      method,
      headers: { 'Content-Type': 'application/json', Origin: origin, ...(person ? { 'X-Mia-Person': person } : {}) },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  // The live connection's handshake: its status only.
  const live = (person) => new Promise((resolve, reject) => {
    const request = http.request(`${origin}/api/conversations/ws`, { headers: {
      Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': Buffer.from('the sample nonce').toString('base64'),
      Origin: origin, ...(person ? { 'X-Mia-Person': person } : {}),
    } });
    request.on('upgrade', (response, socket) => { socket.destroy(); resolve(response.statusCode); });
    request.on('response', (response) => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
    request.end();
  });
  return { as, live };
}

const ids = (list) => list.body.conversations.map((conversation) => conversation.id);

test.before(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'mia-shared-team-'));
  await mkdir(path.join(root, 'hermes'));
});
test.after(() => rm(root, { recursive: true, force: true }));

test('a Mia that is not the team\'s shared one ignores X-Mia-Person', async (t) => {
  const { as } = await startMia(t, false);
  const made = await as(ANA)('POST', '/conversations', { type: 'group', name: 'Room' });
  assert.equal(made.status, 201, JSON.stringify(made.body));
  before = made.body.conversation;
  assert.equal(before.metadata.person, undefined);
  const posted = await as(ANA)('POST', `/conversations/${before.id}/events`, { content: { text: 'hi' } });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  assert.equal(posted.body.event.metadata.person, undefined);
  for (const person of [BO, null]) assert.ok(ids(await as(person)('GET', '/conversations')).includes(before.id));
  assert.equal((await as(BO)('POST', `/conversations/${before.id}/share`, { shared: false })).status, 403);
});

test('on the team\'s shared Mia a member sees their own chats and those shared with the team', async (t) => {
  const { as, live } = await startMia(t, true);
  const ana = as(ANA);
  const bo = as(BO);
  assert.equal((await as(null)('GET', '/conversations')).status, 401);
  assert.equal(await live(null), 401);
  assert.equal(await live(BO), 101);

  const mine = await ana('POST', '/conversations', { type: 'agent', metadata: { person: BO, visibility: 'public' } });
  assert.equal(mine.status, 201, JSON.stringify(mine.body));
  const chat = mine.body.conversation;
  assert.deepEqual([chat.metadata.person, chat.metadata.visibility], [ANA, 'private']);
  assert.equal((await ana('POST', '/conversations', { type: 'agent' })).body.conversation.id, chat.id, 'her Mia chat is the same next time');
  const bos = (await bo('POST', '/conversations', { type: 'agent' })).body.conversation;
  assert.notEqual(bos.id, chat.id);

  const posted = await ana('POST', `/conversations/${chat.id}/events`, { content: { text: 'quote 12' }, metadata: { person: BO } });
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  assert.equal(posted.body.event.metadata.person, ANA);

  // Private: Bo does not see it, read it or write in it.
  assert.ok(!ids(await bo('GET', '/conversations')).includes(chat.id));
  assert.ok(ids(await bo('GET', '/conversations')).includes(bos.id));
  assert.ok(!ids(await ana('GET', '/conversations')).includes(bos.id));
  for (const [method, route, body] of [
    ['GET', `/conversations/${chat.id}`],
    ['GET', `/conversations/${chat.id}/events`],
    ['POST', `/conversations/${chat.id}/events`, { content: { text: 'hello' } }],
    ['POST', `/conversations/${chat.id}/share`, { shared: true }],
  ]) assert.equal((await bo(method, route, body)).status, 404, `${method} ${route}`);

  // Shared with the team: Bo reads it as Ana wrote it.
  assert.equal((await ana('POST', `/conversations/${chat.id}/share`, { shared: true })).status, 200);
  assert.ok(ids(await bo('GET', '/conversations')).includes(chat.id));
  const read = await bo('GET', `/conversations/${chat.id}/events`);
  assert.deepEqual(read.body.events.filter((event) => event.senderType === 'user').map((event) => event.metadata.person), [ANA]);
  // Bo writes there under his own name; Ana's words and the chat stay hers.
  const reply = await bo('POST', `/conversations/${chat.id}/events`, { content: { text: 'thanks' } });
  assert.equal(reply.body.event.metadata.person, BO);
  for (const [method, route, body] of [
    ['PATCH', `/conversations/${chat.id}/events/${posted.body.event.id}`, { content: { text: 'changed' } }],
    ['DELETE', `/conversations/${chat.id}/events/${posted.body.event.id}`],
    ['POST', `/conversations/${chat.id}/restart`, {}],
    ['POST', `/conversations/${chat.id}/share`, { shared: false }],
    ['DELETE', `/conversations/${chat.id}`],
  ]) assert.equal((await bo(method, route, body)).status, 403, `${method} ${route}`);
  assert.equal((await ana('POST', `/conversations/${chat.id}/share`, { shared: false })).status, 200);
  assert.ok(!ids(await bo('GET', '/conversations')).includes(chat.id));

  // What there was before stays for everyone.
  for (const member of [ana, bo]) assert.ok(ids(await member('GET', '/conversations')).includes(before.id));
});
