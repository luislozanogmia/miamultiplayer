import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const store = require('./db.js');
const Database = require('better-sqlite3');
const BACKEND_DIR = path.dirname(new URL(import.meta.url).pathname);

// The worktree's node_modules symlink can point at a stale location on this
// machine; when that's the case, fall back to the sibling checkout's real
// node_modules so the spawned server can actually resolve better-sqlite3.
function nodePathFix() {
  try {
    require.resolve('better-sqlite3');
    return '';
  } catch {
    let dir = BACKEND_DIR;
    for (let i = 0; i < 8; i += 1) {
      const candidate = path.join(dir, 'backend', 'node_modules');
      if (fs.existsSync(path.join(candidate, 'better-sqlite3'))) return candidate;
      dir = path.dirname(dir);
    }
    return '';
  }
}

function passwordRecord(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 32);
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(address.port));
    });
  });
}

async function waitForHealth(origin, child, logs) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`server exited early: ${logs.join('')}`);
    try {
      const response = await fetch(`${origin}/healthz`);
      if (response.ok && listeningOn(origin, logs)) return;
    } catch {
      // still starting
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`server health timeout: ${logs.join('')}`);
}

async function waitForFile(filePath, child, logs) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (fs.existsSync(filePath)) return;
    if (child.exitCode !== null) throw new Error(`server exited early: ${logs.join('')}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`test gate timeout: ${filePath}\n${logs.join('')}`);
}

async function waitForLog(logs, child, text) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (logs.join('').includes(text)) return;
    if (child.exitCode !== null) throw new Error(`server exited early: ${logs.join('')}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`test log timeout: ${text}\n${logs.join('')}`);
}

// Seeds rows directly into the sqlite file *before* the server process ever
// opens it, so migrateSchema()/bootstrapAdmins() run against the seeded
// state exactly as they would on a real upgrade.
function seedUsers(dbPath, rows) {
  const database = store.openDb(dbPath, '');
  for (const row of rows) {
    database
      .prepare(
        'INSERT INTO users (email, password, display_name, initials, role, disabled, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(row.email, passwordRecord(row.password), 'Test User', 'TU', row.role || 'member', row.disabled ? 1 : 0, new Date().toISOString());
  }
  database.close();
}

const BOOT_ADMIN = { email: 'boot-admin@example.com', password: 'correct-horse-battery-staple' };

// freePort() closes its probe before the server binds, so another test
// file (or any outgoing socket) can take the port in between. The server
// then dies with EADDRINUSE; start it again on a fresh port.
async function startServer(...args) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await startServerOnce(...args);
    } catch (error) {
      if (attempt >= 5 || !String(error && error.message).includes('EADDRINUSE')) throw error;
    }
  }
}

// /healthz can answer from another test's server that holds the port; only
// this child's own listening line proves the answer came from it.
function listeningOn(origin, logs) {
  return logs.join('').includes(`listening on port ${new URL(origin).port}\n`);
}

async function startServerOnce({
  extraEnv = {}, seedRows = [], includeBootAdmin = true, preloadScript = '', cronRace = false,
  existingRoot = '',
} = {}) {
  const tempDir = existingRoot || await mkdtemp(path.join(os.tmpdir(), 'miaos-admin-test-'));
  const dbPath = path.join(tempDir, 'mia.db');
  const hermesHome = path.join(tempDir, 'hermes');
  const hermesAgentRoot = path.join(hermesHome, 'hermes-agent');
  fs.mkdirSync(hermesAgentRoot, { recursive: true });
  const preloadPath = preloadScript ? path.join(tempDir, 'test-preload.cjs') : '';
  const dispatchReadyPath = preloadScript ? path.join(tempDir, 'dispatch-gate-ready') : '';
  const cronScanReadyPath = cronRace ? path.join(tempDir, 'cron-scan-ready') : '';
  const cronReleasePath = cronRace ? path.join(tempDir, 'cron-release') : '';
  if (preloadPath) fs.writeFileSync(preloadPath, preloadScript, { encoding: 'utf8', mode: 0o600 });
  if (!existingRoot) {
    seedUsers(dbPath, [ ...(includeBootAdmin ? [{ ...BOOT_ADMIN, role: 'member' }] : []), ...seedRows]);
  }

  const port = await freePort();
  let gatewayPort = await freePort();
  while (gatewayPort === port) gatewayPort = await freePort();
  const origin = `http://127.0.0.1:${port}`;
  const logs = [];
  const nodeModulesFix = nodePathFix();
  const child = spawn(process.execPath, ['server.js'], {
    cwd: BACKEND_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...(nodeModulesFix ? { NODE_PATH: nodeModulesFix } : {}),
      PORT: String(port),
      MIAOS_HERMES_GATEWAY_PORT: String(gatewayPort),
      GOOGLE_REDIRECT_URI: `${origin}/api/connections/google/callback`,
      DB_PATH: dbPath,
      DATA_DIR: '',
      HERMES_HOME: hermesHome,
      HERMES_AGENT_ROOT: hermesAgentRoot,
      HERMES_BIN: process.execPath,
      MIAOS_AUTOMATION_ARTIFACT_DIR: path.join(tempDir, 'bot-artifacts'),
      MIAOS_GOOGLE_ACCOUNT_OWNER: BOOT_ADMIN.email,
      MIAOS_ARTIFACT_DIR: path.join(tempDir, 'workspace-artifacts'),
      MIAOS_ATTACHMENT_DIR: path.join(tempDir, 'conversation-attachments'),
      MIAOS_NO_AUTH: '0',
      INSTANCE_DOMAINS: 'example.com',
      ADMIN_EMAILS: BOOT_ADMIN.email,
      ...(preloadPath ? {
        NODE_OPTIONS: `${process.env.NODE_OPTIONS || ''} --require=${preloadPath}`.trim(),
        MIAOS_TEST_GATE_READY: dispatchReadyPath,
      } : {}),
      ...(cronRace ? {
        MIAOS_TEST_CRON_SCAN_READY: cronScanReadyPath,
        MIAOS_TEST_CRON_RELEASE: cronReleasePath,
      } : {}),
      ...extraEnv,
    },
  });
  child.stdout.on('data', (chunk) => logs.push(chunk.toString()));
  child.stderr.on('data', (chunk) => logs.push(chunk.toString()));
  await waitForHealth(origin, child, logs);
  return { origin, child, logs, tempDir, dbPath, dispatchReadyPath, cronScanReadyPath, cronReleasePath };
}

async function stopServer({ child, tempDir }, { preserve = false } = {}) {
  if (child.exitCode === null) {
    child.kill();
    await new Promise((resolve) => child.once('exit', resolve));
  }
  if (!preserve) await rm(tempDir, { recursive: true, force: true });
}

async function login(origin, email, password) {
  const response = await fetch(`${origin}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  const cookie = response.headers.get('set-cookie');
  return { response, cookie: cookie ? cookie.split(';', 1)[0] : null };
}

async function loginAsBootAdmin(server) {
  const { response, cookie } = await login(server.origin, BOOT_ADMIN.email, BOOT_ADMIN.password);
  assert.equal(response.status, 200);
  return cookie;
}

test('Mia file list and download belong only to the installation owner in Solo', async (t) => {
  const workspaceDir = await mkdtemp(path.join(os.tmpdir(), 'mia-files-owner-'));
  t.after(() => rm(workspaceDir, { recursive: true, force: true }));
  const member = { email: 'member@example.com', password: 'member-test-password' };
  const server = await startServer({ seedRows: [member], extraEnv: { MIAOS_WORKSPACE_DIR: workspaceDir } });
  t.after(() => stopServer(server));
  fs.mkdirSync(path.join(workspaceDir, 'Mia'), { recursive: true });
  fs.writeFileSync(path.join(workspaceDir, 'Mia', 'owner.txt'), 'owner only');
  const ownerCookie = await loginAsBootAdmin(server);
  const other = await login(server.origin, member.email, member.password);
  assert.equal(other.response.status, 200);
  const get = (route, cookie, workspace) => fetch(server.origin + route, {
    headers: { Cookie: cookie, 'x-miaos-workspace': workspace },
  });
  for (const route of ['/api/mia-files', '/api/mia-files/download?name=owner.txt']) {
    assert.equal((await get(route, other.cookie, 'solo')).status, 404, 'another account cannot read owner files');
    assert.equal((await get(route, ownerCookie, 'multiplayer_test')).status, 404, 'company context cannot read Solo files');
  }
  const list = await get('/api/mia-files', ownerCookie, 'solo');
  assert.equal(list.status, 200);
  assert.ok((await list.json()).files.some((file) => file.name === 'owner.txt'));
  const download = await get('/api/mia-files/download?name=owner.txt', ownerCookie, 'solo');
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'owner only');
});

test('large valid skill definitions cross only the exact Hub proxy version route', async (t) => {
  let forwardedBytes = 0;
  const hub = http.createServer(async (request, response) => {
    for await (const chunk of request) forwardedBytes += chunk.length;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"proposal":{"version":1}}');
  });
  await new Promise((resolve) => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => hub.close(resolve)));
  const server = await startServer({ extraEnv: { MIA_HUB_URL: `http://127.0.0.1:${hub.address().port}` } });
  t.after(() => stopServer(server));
  const team = 'a'.repeat(32), channel = 'c'.repeat(32), bot = 'b'.repeat(32);
  const route = `/api/hub/v1/teams/${team}/channels/${channel}/bots/${bot}/versions`;
  const skills = Array.from({ length: 10 }, (_, i) => ({ name: `Skill ${i}`, body: 'Use the files.',
    files: Array.from({ length: 5 }, (_, j) => ({ path: `file-${j}.txt`, body: '\u0001'.repeat(50000) })) }));
  const payload = JSON.stringify({ mode: 'fork', instructions: 'Use the skills.', skills });
  assert.ok(Buffer.byteLength(payload) > 12 * 1024 * 1024);
  const headers = { authorization: 'Bearer fixture.token', origin: server.origin, 'content-type': 'application/json' };
  const accepted = await fetch(server.origin + route, { method: 'POST', headers, body: payload });
  assert.equal(accepted.status, 200);
  assert.equal(forwardedBytes, Buffer.byteLength(payload));
  const rejected = await fetch(server.origin + `/api/hub/v1/teams/${team}/channels`, { method: 'POST', headers, body: payload });
  assert.equal(rejected.status, 413);
  assert.equal(forwardedBytes, Buffer.byteLength(payload), 'ordinary routes never forward the oversized body');
  const shareRoute = server.origin + '/api/hub-bots/share';
  const shareBody = JSON.stringify({ teamId: team, channelId: channel, localBotId: 'missing', skills });
  assert.ok(Buffer.byteLength(shareBody) > 12 * 1024 * 1024);
  const unauthenticated = await fetch(shareRoute, { method: 'POST', headers: { origin: server.origin, 'content-type': 'application/json' }, body: shareBody });
  assert.equal(unauthenticated.status, 401, 'the large share body is refused before parsing without a session');
  const cookie = await loginAsBootAdmin(server);
  const authenticated = await fetch(shareRoute, { method: 'POST', headers: { cookie, origin: server.origin, 'content-type': 'application/json' }, body: shareBody });
  assert.equal(authenticated.status, 403, 'a valid session reaches the share guard beyond the 12 MiB parser');
});

test('Mia chat dispatch selects a defined Hermes profile and posts the reply', async () => {
  const preloadScript = `
const fs = require('node:fs');
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.startHermesGatewayRuntime = async () => {};
inference.closeHermesGatewayRuntime = async () => {};
inference.runInferenceViaHermesGateway = async ({ options }) => {
  fs.writeFileSync(process.env.MIAOS_TEST_GATE_READY, options.profile);
  return { text: 'Fixture Mia reply', storedSessionId: null };
};
`;
  const server = await startServer({ preloadScript });
  try {
    const cookie = await loginAsBootAdmin(server);
    const created = await fetch(`${server.origin}/api/conversations`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'agent', name: 'Mia', metadata: { agentId: 'gateway' } }),
    });
    assert.equal(created.status, 201);
    const conversation = (await created.json()).conversation;
    const sent = await fetch(`${server.origin}/api/conversations/${conversation.id}/events`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ content: { text: 'Can you draft a bot for me?' }, clientIdempotencyKey: 'profile-binding-regression' }),
    });
    assert.equal(sent.status, 201);
    await waitForFile(server.dispatchReadyPath, server.child, server.logs);
    assert.equal(fs.readFileSync(server.dispatchReadyPath, 'utf8'), 'miaos-agent-runtime');
    let replyFound = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const events = await fetch(`${server.origin}/api/conversations/${conversation.id}/events`, { headers: { cookie } });
      assert.equal(events.status, 200);
      if ((await events.text()).includes('Fixture Mia reply')) {
        replyFound = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(replyFound, true, `Mia reply was not posted: ${server.logs.join('')}`);
  } finally {
    await stopServer(server);
  }
});

test('bot chat dispatch selects its restricted Hermes profile and posts the reply', async () => {
  const preloadScript = `
const fs = require('node:fs');
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.startHermesGatewayRuntime = async () => {};
inference.closeHermesGatewayRuntime = async () => {};
inference.runInference = async (_prompt, options) => {
  fs.writeFileSync(process.env.MIAOS_TEST_GATE_READY, options.profile);
  return { text: 'Fixture bot reply' };
};
// A bot's own chat runs on its persistent session; check the profile the
// real option mapping picks for it.
inference.runInferenceViaHermesGateway = async ({ options }) => {
  fs.writeFileSync(process.env.MIAOS_TEST_GATE_READY, inference.persistentSessionOptions(options).profile);
  return { text: 'Fixture bot reply' };
};
`;
  const server = await startServer({ preloadScript });
  try {
    const cookie = await loginAsBootAdmin(server);
    const created = await fetch(`${server.origin}/api/bots`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Chat Profile Fixture',
        instructions: '# Fixture bot\n\nReply to this test.\n',
        model: 'fixture-model',
        status: 'draft',
        automations: [],
        departments: [],
      }),
    });
    assert.equal(created.status, 201, await created.text());
    const database = new Database(server.dbPath, { readonly: true });
    const botConversation = database.prepare("SELECT id FROM conversations WHERE type = 'bot' LIMIT 1").get();
    database.close();
    assert.ok(botConversation);
    const sent = await fetch(`${server.origin}/api/conversations/${botConversation.id}/events`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ content: { text: 'Please reply.' }, clientIdempotencyKey: 'bot-profile-binding-regression' }),
    });
    assert.equal(sent.status, 201, await sent.text());
    await waitForFile(server.dispatchReadyPath, server.child, server.logs);
    assert.equal(fs.readFileSync(server.dispatchReadyPath, 'utf8'), 'miaos-bot-worker');
    let replyFound = false;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const events = await fetch(`${server.origin}/api/conversations/${botConversation.id}/events`, { headers: { cookie } });
      assert.equal(events.status, 200);
      if ((await events.text()).includes('Fixture bot reply')) {
        replyFound = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(replyFound, true, `Bot reply was not posted: ${server.logs.join('')}`);
  } finally {
    await stopServer(server);
  }
});

test('a bot instruction block waits for owner review, rejects bearer approval, and saves once', async () => {
  const preloadScript = `
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.startHermesGatewayRuntime = async () => {};
inference.closeHermesGatewayRuntime = async () => {};
inference.runInferenceViaHermesGateway = async () => ({ text: 'I changed it.\\n<MIA_INSTRUCTIONS>Approved fixture instructions.</MIA_INSTRUCTIONS>' });
`;
  const server = await startServer({ preloadScript });
  try {
    const cookie = await loginAsBootAdmin(server);
    const created = await fetch(`${server.origin}/api/bots`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Instruction Review Fixture', instructions: 'Original fixture instructions.',
        model: 'fixture-model', status: 'draft', automations: [], departments: [] }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    const bot = createdBody.bot || createdBody;
    const database = new Database(server.dbPath, { readonly: true });
    const chat = database.prepare("SELECT id FROM conversations WHERE type = 'bot' AND metadata LIKE ? LIMIT 1")
      .get(`%${bot.id}%`);
    database.close();
    assert.ok(chat);
    const sent = await fetch(`${server.origin}/api/conversations/${chat.id}/events`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ content: { text: 'Summarize this page.' }, clientIdempotencyKey: 'instruction-review-fixture' }),
    });
    assert.equal(sent.status, 201);
    let proposalEvent;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await fetch(`${server.origin}/api/conversations/${chat.id}/events`, { headers: { cookie } });
      const payload = await response.json();
      proposalEvent = (payload.events || []).find((event) => event.metadata && event.metadata.instructionProposal);
      if (proposalEvent) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(proposalEvent, 'the bot posted a pending review card');
    assert.equal(proposalEvent.metadata.instructionProposal.status, 'pending');
    const readBot = async () => {
      const response = await fetch(`${server.origin}/api/bots/${bot.id}`, { headers: { cookie } });
      const body = await response.json();
      return body.bot || body;
    };
    assert.match((await readBot()).instructions, /Original fixture instructions/);
    const createdKey = await fetch(`${server.origin}/api/keys`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ name: 'fixture-key' }),
    });
    assert.equal(createdKey.status, 201);
    const { key } = await createdKey.json();
    const route = `${server.origin}/api/bots/${bot.id}/instruction-proposals/${proposalEvent.id}`;
    const automationRoute = `${server.origin}/api/bots/${bot.id}/automation-proposals/${proposalEvent.id}`;
    assert.equal((await fetch(automationRoute, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }) })).status, 401);
    assert.equal((await fetch(automationRoute, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }) })).status, 404);
    assert.equal((await fetch(route, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }) })).status, 401);
    assert.match((await readBot()).instructions, /Original fixture instructions/);
    const accepted = await fetch(route, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }) });
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.equal((await accepted.json()).event.metadata.instructionProposal.status, 'accepted');
    assert.match((await readBot()).instructions, /Approved fixture instructions/);
    assert.equal((await fetch(route, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }) })).status, 409);

    const second = await fetch(`${server.origin}/api/conversations/${chat.id}/events`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ content: { text: 'Summarize another page.' }, clientIdempotencyKey: 'instruction-review-stale' }),
    });
    assert.equal(second.status, 201);
    let staleEvent;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await fetch(`${server.origin}/api/conversations/${chat.id}/events`, { headers: { cookie } });
      const payload = await response.json();
      staleEvent = (payload.events || []).find((event) => event.id !== proposalEvent.id
        && event.metadata && event.metadata.instructionProposal?.status === 'pending');
      if (staleEvent) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(staleEvent, 'the second turn proposed another review card');
    const packageRoot = path.join(server.tempDir, 'bots');
    const packageDir = fs.readdirSync(packageRoot).map((name) => path.join(packageRoot, name))
      .find((candidate) => fs.existsSync(path.join(candidate, 'AGENTS.md')));
    assert.ok(packageDir);
    fs.writeFileSync(path.join(packageDir, 'AGENTS.md'), 'Newer fixture instructions.\n');
    const staleRoute = `${server.origin}/api/bots/${bot.id}/instruction-proposals/${staleEvent.id}`;
    const stale = await fetch(staleRoute, { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ decision: 'accept' }) });
    assert.equal(stale.status, 409);
    assert.equal((await stale.json()).proposal.status, 'stale');
    assert.equal(fs.readFileSync(path.join(packageDir, 'AGENTS.md'), 'utf8'), 'Newer fixture instructions.\n');
  } finally {
    await stopServer(server);
  }
});

// The same card route as above, for an automation: the bot is the owner's
// Solo bot, opened from a company's My Bots, so the app names the company.
test('a Solo bot\'s automation card can be accepted while a company is open', async () => {
  const block = JSON.stringify({ schemaVersion: 1, action: 'create', automation: {
    name: 'Weekly fixture review', goal: 'Review the fixture list', output: 'A short list in this chat',
    schedule: { frequency: 'weekly', day: 'wednesday', time: '19:00', timezone: 'America/Monterrey' },
    steps: ['Read the list', 'Post the summary'],
  } });
  const preloadScript = `
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.startHermesGatewayRuntime = async () => {};
inference.closeHermesGatewayRuntime = async () => {};
inference.runInferenceViaHermesGateway = async () => ({ text: 'Here it is.\\n<MIA_AUTOMATION>' + ${JSON.stringify(block)} + '</MIA_AUTOMATION>' });
const cronSync = require(${JSON.stringify(path.join(BACKEND_DIR, 'cron-sync.js'))});
cronSync.syncBotAutomation = async (bot) => ({
  ...bot,
  hermesCronJobIds: Object.fromEntries((bot.automations || []).map((automation) => [automation.id, 'fixture-job-' + automation.id])),
});
`;
  const server = await startServer({ preloadScript });
  try {
    const cookie = await loginAsBootAdmin(server);
    const company = `hub_${'b'.repeat(32)}`;
    const solo = { cookie, 'content-type': 'application/json', 'x-miaos-workspace': 'solo' };
    const inCompany = { cookie, 'content-type': 'application/json', 'x-miaos-workspace': company };
    const created = await fetch(`${server.origin}/api/bots`, {
      method: 'POST', headers: solo,
      body: JSON.stringify({ name: 'Solo Automation Fixture', instructions: 'Original solo instructions.',
        model: 'fixture-model', status: 'running', automations: [], departments: [] }),
    });
    assert.equal(created.status, 201, await created.clone().text());
    const createdBody = await created.json();
    const bot = createdBody.bot || createdBody;
    assert.equal(bot.workspaceId, 'solo');
    const database = new Database(server.dbPath, { readonly: true });
    const chat = database.prepare("SELECT id FROM conversations WHERE type = 'bot' AND metadata LIKE ? LIMIT 1")
      .get(`%${bot.id}%`);
    database.close();
    assert.ok(chat);
    const sent = await fetch(`${server.origin}/api/conversations/${chat.id}/events?workspace=solo`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ content: { text: 'Review the list every Wednesday.' }, clientIdempotencyKey: 'automation-card-company-open' }),
    });
    assert.equal(sent.status, 201);
    let proposalEvent;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await fetch(`${server.origin}/api/conversations/${chat.id}/events?workspace=solo`, { headers: { cookie } });
      const payload = await response.json();
      proposalEvent = (payload.events || []).find((event) => event.metadata && event.metadata.automationProposal);
      if (proposalEvent) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(proposalEvent, `the bot posted a pending automation card: ${server.logs.join('')}`);
    assert.equal(proposalEvent.metadata.automationProposal.status, 'pending');

    const route = `${server.origin}/api/bots/${bot.id}/automation-proposals/${proposalEvent.id}`;
    // A card that is not in this bot's chat is refused with a reason, not a field error.
    const missing = await fetch(`${server.origin}/api/bots/${bot.id}/automation-proposals/evt_missing`, {
      method: 'POST', headers: inCompany, body: JSON.stringify({ decision: 'accept' }) });
    assert.equal(missing.status, 404);
    assert.match((await missing.json()).message, /could not find this card/);

    const accepted = await fetch(route, { method: 'POST', headers: inCompany, body: JSON.stringify({ decision: 'accept' }) });
    assert.equal(accepted.status, 200, await accepted.clone().text());
    const body = await accepted.json();
    assert.equal(body.event.metadata.automationProposal.status, 'accepted');
    assert.equal(body.event.metadata.automationProposal.schedule, 'scheduled', 'the scheduler was synced');
    assert.equal(body.bot.workspaceId, 'solo', 'accepting does not move the bot into the company');
    assert.equal(body.bot.automations.length, 1);
    assert.equal(body.bot.automations[0].name, 'Weekly fixture review');
    assert.ok(body.bot.hermesCronJobIds[body.bot.automations[0].id]);
    assert.equal((await fetch(route, { method: 'POST', headers: inCompany, body: JSON.stringify({ decision: 'accept' }) })).status, 409);
  } finally {
    await stopServer(server);
  }
});

// Ask-before-do off: the bot's own block is saved at once, no card to
// confirm, and the chat says what was done. pause then turns it off.
test('with ask-before-do off a bot builds and pauses its own automation', async () => {
  const create = JSON.stringify({ schemaVersion: 1, action: 'create', automation: {
    name: 'Direct fixture check', goal: 'Check the fixture list',
    schedule: { frequency: 'daily', time: '09:00', timezone: 'America/Monterrey' },
    steps: ['Read the list', 'Post the summary'],
  } });
  const preloadScript = `
const fs = require('fs');
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.startHermesGatewayRuntime = async () => {};
inference.closeHermesGatewayRuntime = async () => {};
let turn = 0;
inference.runInferenceViaHermesGateway = async (...args) => {
  turn += 1;
  if (turn === 1) return { text: 'Done.\\n<MIA_AUTOMATION>' + ${JSON.stringify(create)} + '</MIA_AUTOMATION>' };
  const text = JSON.stringify(args);
  const id = (text.match(/id (automation-[0-9a-f-]+): Direct fixture check/) || [])[1] || 'missing';
  const action = turn === 2 ? 'pause' : 'resume';
  return { text: 'Done.\\n<MIA_AUTOMATION>{"schemaVersion":1,"action":"' + action + '","automationId":"' + id + '"}</MIA_AUTOMATION>' };
};
const cronSync = require(${JSON.stringify(path.join(BACKEND_DIR, 'cron-sync.js'))});
cronSync.syncBotAutomation = async (bot) => ({
  ...bot,
  hermesCronJobIds: Object.fromEntries((bot.automations || []).map((automation) => [automation.id, 'fixture-job-' + automation.id])),
});
`;
  const server = await startServer({ preloadScript });
  try {
    const cookie = await loginAsBootAdmin(server);
    const solo = { cookie, 'content-type': 'application/json', 'x-miaos-workspace': 'solo' };
    const off = await fetch(`${server.origin}/api/settings/ask-before-do`, { method: 'POST', headers: solo, body: JSON.stringify({ enabled: false }) });
    assert.equal(off.status, 200, await off.clone().text());
    const created = await fetch(`${server.origin}/api/bots`, {
      method: 'POST', headers: solo,
      body: JSON.stringify({ name: 'Direct Automation Fixture', instructions: 'Fixture.', model: 'fixture-model', status: 'running', automations: [], departments: [] }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    const bot = createdBody.bot || createdBody;
    const database = new Database(server.dbPath, { readonly: true });
    const chat = database.prepare("SELECT id FROM conversations WHERE type = 'bot' AND metadata LIKE ? LIMIT 1").get(`%${bot.id}%`);
    database.close();
    const say = (text, key) => fetch(`${server.origin}/api/conversations/${chat.id}/events?workspace=solo`, {
      method: 'POST', headers: solo, body: JSON.stringify({ content: { text }, clientIdempotencyKey: key }) });
    const waitFor = async (pick) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const payload = await (await fetch(`${server.origin}/api/conversations/${chat.id}/events?workspace=solo`, { headers: solo })).json();
        const found = (payload.events || []).find(pick);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return null;
    };
    assert.equal((await say('Check the list every morning.', 'direct-create')).status, 201);
    const saved = await waitFor((event) => event.metadata && event.metadata.automationProposal);
    assert.ok(saved, `the bot posted its automation: ${server.logs.join('')}`);
    const proposal = saved.metadata.automationProposal;
    assert.equal(proposal.status, 'accepted', 'no card waits for the owner');
    assert.equal(proposal.appliedByBot, true);
    assert.equal(proposal.schedule, 'scheduled');
    let stored = (await (await fetch(`${server.origin}/api/bots/${bot.id}`, { headers: solo })).json());
    stored = stored.bot || stored.agent || stored;
    assert.equal(stored.automations.length, 1);
    assert.equal(stored.automations[0].enabled, true);

    assert.equal((await say('Pause it for now.', 'direct-pause')).status, 201);
    const paused = await waitFor((event) => event.metadata && event.metadata.automationControl);
    assert.ok(paused, `the bot posted its pause: ${server.logs.join('')}`);
    assert.equal(paused.metadata.automationControl.status, 'paused');
    stored = (await (await fetch(`${server.origin}/api/bots/${bot.id}`, { headers: solo })).json());
    stored = stored.bot || stored.agent || stored;
    assert.equal(stored.automations[0].enabled, false);

    const on = await fetch(`${server.origin}/api/settings/ask-before-do`, { method: 'POST', headers: solo, body: JSON.stringify({ enabled: true }) });
    assert.equal(on.status, 200);
    assert.equal((await say('Resume it.', 'review-resume')).status, 201);
    const resumeCard = await waitFor((event) => event.metadata && event.metadata.automationProposal?.action === 'resume');
    assert.ok(resumeCard, `the bot posted a resume review card: ${server.logs.join('')}`);
    assert.equal(resumeCard.metadata.automationProposal.status, 'pending');
    stored = (await (await fetch(`${server.origin}/api/bots/${bot.id}`, { headers: solo })).json());
    stored = stored.bot || stored.agent || stored;
    assert.equal(stored.automations[0].enabled, false, 'a model block alone cannot resume recurring work');

    const route = `${server.origin}/api/bots/${bot.id}/automation-proposals/${resumeCard.id}`;
    const accepted = await fetch(route, { method: 'POST', headers: solo, body: JSON.stringify({ decision: 'accept' }) });
    assert.equal(accepted.status, 200, await accepted.clone().text());
    const result = await accepted.json();
    assert.equal(result.event.metadata.automationProposal.status, 'accepted');
    assert.equal(result.bot.automations[0].enabled, true);
    assert.equal((await fetch(route, { method: 'POST', headers: solo, body: JSON.stringify({ decision: 'accept' }) })).status, 409);

    const repaused = { ...result.bot.automations[0], enabled: false };
    const reset = await fetch(`${server.origin}/api/bots/${bot.id}`, { method: 'PUT', headers: solo,
      body: JSON.stringify({ automations: [repaused] }) });
    assert.equal(reset.status, 200, await reset.clone().text());
    assert.equal((await say('Resume it again.', 'review-resume-stale')).status, 201);
    const staleCard = await waitFor((event) => event.id !== resumeCard.id && event.metadata?.automationProposal?.action === 'resume');
    assert.ok(staleCard);
    const changed = { ...repaused, goal: 'A changed and more sensitive goal' };
    const edit = await fetch(`${server.origin}/api/bots/${bot.id}`, { method: 'PUT', headers: solo,
      body: JSON.stringify({ automations: [changed] }) });
    assert.equal(edit.status, 200, await edit.clone().text());
    const staleAnswer = await fetch(`${server.origin}/api/bots/${bot.id}/automation-proposals/${staleCard.id}`, {
      method: 'POST', headers: solo, body: JSON.stringify({ decision: 'accept' }) });
    assert.equal(staleAnswer.status, 409, 'approval cannot enable a changed recurring job');
    assert.equal((await staleAnswer.json()).proposal.status, 'stale');
    stored = (await (await fetch(`${server.origin}/api/bots/${bot.id}`, { headers: solo })).json());
    stored = stored.bot || stored.agent || stored;
    assert.equal(stored.automations[0].enabled, false);
    assert.equal(stored.automations[0].goal, changed.goal);
  } finally {
    await stopServer(server);
  }
});

// MCP apps: the owner's own bot turn runs in the bots' apps profile and is told
// which apps it has; its request reaches Mia's chat as a suggestion. Mia does
// not act until the owner sends a separate message asking for the app.
test('the owner\'s bot gets the owner\'s MCP apps and can ask Mia for a new one', async () => {
  const appsRoot = await mkdtemp(path.join(os.tmpdir(), 'miaos-bot-mcp-'));
  const appsFile = path.join(appsRoot, 'mcp-apps.json');
  require('./mcp-apps').createMcpAppsStore(appsFile).add({ name: 'Asana', url: 'https://mcp.asana.com/v2/mcp', auth: 'oauth' });
  const turnsLog = path.join(appsRoot, 'turns.jsonl');
  const request = JSON.stringify({ schemaVersion: 1, app: 'Attio CRM', why: 'Read deals for the pipeline review', docsUrl: 'https://docs.attio.com/mcp/overview' });
  const preloadScript = `
const fs = require('fs');
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.startHermesGatewayRuntime = async () => {};
inference.closeHermesGatewayRuntime = async () => {};
inference.runInferenceViaHermesGateway = async (input) => {
  const options = (input && input.options) || {};
  fs.appendFileSync(${JSON.stringify(turnsLog)}, JSON.stringify({ bot: options.botWorker === true, profile: options.profile || '', message: String(input && input.message || '') }) + '\\n');
  if (options.botWorker === true) return { text: 'I asked Mia for Attio.\\n<MIA_MCP_REQUEST>' + ${JSON.stringify(request)} + '</MIA_MCP_REQUEST>' };
  return { text: 'Here is the app to review.' };
};
`;
  const server = await startServer({ preloadScript, extraEnv: { MIAOS_MCP_APPS_FILE: appsFile } });
  try {
    const cookie = await loginAsBootAdmin(server);
    const solo = { cookie, 'content-type': 'application/json', 'x-miaos-workspace': 'solo' };
    const mia = await fetch(`${server.origin}/api/conversations`, { method: 'POST', headers: solo,
      body: JSON.stringify({ type: 'agent', name: 'Mia', metadata: { agentId: 'gateway' } }) });
    assert.equal(mia.status, 201);
    const miaChat = (await mia.json()).conversation;
    const created = await fetch(`${server.origin}/api/bots`, { method: 'POST', headers: solo,
      body: JSON.stringify({ name: 'CRM Fixture', instructions: 'Fixture.', model: 'fixture-model', status: 'running', automations: [], departments: [] }) });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    const bot = createdBody.bot || createdBody;
    const database = new Database(server.dbPath, { readonly: true });
    const chat = database.prepare("SELECT id FROM conversations WHERE type = 'bot' AND metadata LIKE ? LIMIT 1").get(`%${bot.id}%`);
    database.close();
    const events = async (id) => ((await (await fetch(`${server.origin}/api/conversations/${id}/events?workspace=solo`, { headers: solo })).json()).events || []);
    const waitFor = async (id, pick) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const found = (await events(id)).find(pick);
        if (found) return found;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return null;
    };
    const said = await fetch(`${server.origin}/api/conversations/${chat.id}/events?workspace=solo`, { method: 'POST', headers: solo,
      body: JSON.stringify({ content: { text: 'We need Attio for the deals.' }, clientIdempotencyKey: 'bot-mcp-ask' }) });
    assert.equal(said.status, 201);
    const reply = await waitFor(chat.id, (event) => event.metadata && event.metadata.mcpAppRequest);
    assert.ok(reply, `the bot posted its request: ${server.logs.join('')}`);
    assert.equal(reply.metadata.mcpAppRequest.status, 'sent');
    assert.equal(reply.metadata.mcpAppRequest.miaConversationId, miaChat.id);
    assert.equal(/MIA_MCP_REQUEST/.test(JSON.stringify(reply.content)), false, 'the block never shows');
    const asked = await waitFor(miaChat.id, (event) => event.metadata && event.metadata.requestedByBot);
    assert.ok(asked, 'the request reached Mia\'s chat');
    assert.equal(asked.senderType, 'agent');
    assert.equal(asked.metadata.requestedByBot.id, bot.id);
    assert.equal(asked.metadata.mcpAppSuggestion.app, 'Attio CRM');
    assert.match(asked.content.text, /CRM Fixture suggested an MCP app: Attio CRM\./);
    assert.equal(fs.readFileSync(turnsLog, 'utf8').trim().split('\n').filter((line) => !JSON.parse(line).bot).length, 0,
      'the bot suggestion alone cannot start a Mia turn');
    const ownerAsked = await fetch(`${server.origin}/api/conversations/${miaChat.id}/events?workspace=solo`, { method: 'POST', headers: solo,
      body: JSON.stringify({ content: { text: 'Please find the official MCP server for Attio CRM and show me a card to review.' }, clientIdempotencyKey: 'owner-mcp-ask' }) });
    assert.equal(ownerAsked.status, 201);
    const miaReply = await waitFor(miaChat.id, (event) => event.senderType === 'agent' && /app to review/.test(JSON.stringify(event.content)));
    assert.ok(miaReply, 'Mia answered the request');
    const turns = fs.readFileSync(turnsLog, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const botTurn = turns.find((turn) => turn.bot);
    assert.equal(botTurn.profile, 'miaos-bot-apps-worker', 'the owner\'s turn has the apps');
    assert.match(botTurn.message, /MCP apps \(authoritative\):/);
    assert.match(botTurn.message, /- Asana: added, but its owner still needs to sign in/);
  } finally {
    await stopServer(server);
    fs.rmSync(appsRoot, { recursive: true, force: true });
  }
});

test('only the installation owner can read or stop local bot copies', async () => {
  const server = await startServer({ seedRows: [{ email: 'plain-member@example.com', password: 'another-horse-battery', role: 'member' }] });
  try {
    const ownerCookie = await loginAsBootAdmin(server);
    const member = await login(server.origin, 'plain-member@example.com', 'another-horse-battery');
    assert.equal(member.response.status, 200);
    const copy = require('./bot-copies').startCopy(path.dirname(server.dbPath), { bot: 'Owner bot', title: 'Private work' });
    const list = `${server.origin}/api/bot-copies?bot=Owner%20bot`;
    const stop = `${server.origin}/api/bot-copies/${copy.id}/stop`;
    assert.equal((await fetch(list, { headers: { cookie: member.cookie } })).status, 403);
    assert.equal((await fetch(stop, { method: 'POST', headers: { cookie: member.cookie } })).status, 403);
    assert.equal((await fetch(list, { headers: { cookie: ownerCookie } })).status, 200);
    assert.equal((await fetch(stop, { method: 'POST', headers: { cookie: ownerCookie } })).status, 200);
  } finally {
    await stopServer(server);
  }
});

test('a Solo bot\'s instruction card can be accepted while a company is open', async () => {
  const preloadScript = `
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.startHermesGatewayRuntime = async () => {};
inference.closeHermesGatewayRuntime = async () => {};
inference.runInferenceViaHermesGateway = async () => ({ text: 'Done.\\n<MIA_INSTRUCTIONS>Company-open fixture instructions.</MIA_INSTRUCTIONS>' });
`;
  const server = await startServer({ preloadScript });
  try {
    const cookie = await loginAsBootAdmin(server);
    const solo = { cookie, 'content-type': 'application/json', 'x-miaos-workspace': 'solo' };
    const created = await fetch(`${server.origin}/api/bots`, {
      method: 'POST', headers: solo,
      body: JSON.stringify({ name: 'Solo Review Fixture', instructions: 'Original solo instructions.',
        model: 'fixture-model', status: 'draft', automations: [], departments: [] }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    const bot = createdBody.bot || createdBody;
    assert.equal(bot.workspaceId, 'solo');
    const database = new Database(server.dbPath, { readonly: true });
    const chat = database.prepare("SELECT id FROM conversations WHERE type = 'bot' AND metadata LIKE ? LIMIT 1")
      .get(`%${bot.id}%`);
    database.close();
    assert.ok(chat);
    // The app keeps a company's bot chats with Solo's (localChatWorkspaceKey).
    const sent = await fetch(`${server.origin}/api/conversations/${chat.id}/events?workspace=solo`, {
      method: 'POST', headers: solo,
      body: JSON.stringify({ content: { text: 'Update your instructions.' }, clientIdempotencyKey: 'instruction-review-company-open' }),
    });
    assert.equal(sent.status, 201, await sent.clone().text());
    let proposalEvent;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await fetch(`${server.origin}/api/conversations/${chat.id}/events?workspace=solo`, { headers: solo });
      const payload = await response.json();
      proposalEvent = (payload.events || []).find((event) => event.metadata && event.metadata.instructionProposal);
      if (proposalEvent) break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.ok(proposalEvent, 'the bot posted a pending review card');
    // The card's request carries the open company as its workspace.
    const accepted = await fetch(`${server.origin}/api/bots/${bot.id}/instruction-proposals/${proposalEvent.id}`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-miaos-workspace': `hub_${'a'.repeat(32)}` },
      body: JSON.stringify({ decision: 'accept' }),
    });
    assert.equal(accepted.status, 200, await accepted.clone().text());
    assert.equal((await accepted.json()).event.metadata.instructionProposal.status, 'accepted');
    const packageRoot = path.join(server.tempDir, 'bots');
    const packageDir = fs.readdirSync(packageRoot).map((name) => path.join(packageRoot, name))
      .find((candidate) => candidate.endsWith(`--${bot.id}`));
    assert.ok(packageDir);
    assert.match(fs.readFileSync(path.join(packageDir, 'AGENTS.md'), 'utf8'), /Company-open fixture instructions/);
  } finally {
    await stopServer(server);
  }
});

// My Bots lists your Solo bots while a company is open, and the app sends the
// company's name on every one-bot request.
// A company's My Bots chat is your private chat with your own bot, stored
// with Solo's chats and tagged with the company. Your Bot Instructions reach
// it as they reach the same bot's Solo chat, whichever list the bot is in.
test('your Bot Instructions reach your private bot chats in Solo and in a company', async () => {
  const preloadScript = `
const fs = require('node:fs');
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.startHermesGatewayRuntime = async () => {};
inference.closeHermesGatewayRuntime = async () => {};
inference.runInferenceViaHermesGateway = async ({ seedMessages }) => {
  fs.appendFileSync(process.env.MIAOS_TEST_GATE_READY, JSON.stringify(seedMessages[0].content) + '\\n');
  return { text: 'Fixture bot reply' };
};
`;
  const server = await startServer({ preloadScript });
  try {
    const cookie = await loginAsBootAdmin(server);
    const company = `hub_${'c'.repeat(32)}`;
    const headers = (workspace) => ({ cookie, 'content-type': 'application/json', 'x-miaos-workspace': workspace });
    const saved = await fetch(`${server.origin}/api/settings/instructions`, {
      method: 'POST', headers: headers(company), body: JSON.stringify({ agent: '', bot: 'Answer as the fixture persona.' }),
    });
    assert.equal(saved.status, 200, 'the Settings pane saves the same way while a company is open');
    const makeBot = async (workspace, name) => {
      const created = await fetch(`${server.origin}/api/bots`, {
        method: 'POST', headers: headers(workspace),
        body: JSON.stringify({ name, instructions: 'Fixture brief.', model: 'fixture-model', status: 'draft', automations: [], departments: [] }),
      });
      assert.equal(created.status, 201);
      return (await created.json()).bot;
    };
    const soloBot = await makeBot('solo', 'Solo Persona Fixture');
    const companyBot = await makeBot(company, 'Company Persona Fixture');
    // The app makes a company chat with a Hub sign-in check this test has no
    // Hub for, so the chat is made in Solo and tagged here the way the app tags it.
    const botChat = async (bot) => {
      const made = await fetch(`${server.origin}/api/conversations?workspace=solo`, {
        method: 'POST', headers: headers('solo'), body: JSON.stringify({ type: 'bot', name: bot.name, metadata: { botId: bot.id, departments: [] } }),
      });
      assert.ok(made.status === 201 || made.status === 200, await made.clone().text());
      return (await made.json()).conversation.id;
    };
    const tagForCompany = (id) => {
      const database = new Database(server.dbPath);
      const row = database.prepare('SELECT metadata FROM conversations WHERE id = ?').get(id);
      const metadata = { ...JSON.parse(row.metadata), teamWorkspace: company, source: 'team-bot-chat' };
      database.prepare('UPDATE conversations SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), id);
      database.close();
    };
    const companyChats = [await botChat(soloBot), await botChat(companyBot)];
    companyChats.forEach(tagForCompany);
    // With its first chat now the company's, the Solo bot gets a Solo chat again.
    const soloChat = await botChat(soloBot);
    assert.ok(!companyChats.includes(soloChat));
    let sentCount = 0;
    for (const id of [soloChat, ...companyChats]) {
      // The app sends a request that names a workspace with that workspace.
      const sent = await fetch(`${server.origin}/api/conversations/${id}/events?workspace=solo`, {
        method: 'POST', headers: headers('solo'),
        body: JSON.stringify({ content: { text: 'Who are you?' }, clientIdempotencyKey: `persona-${id}` }),
      });
      assert.equal(sent.status, 201, await sent.clone().text());
      sentCount += 1;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const seen = fs.existsSync(server.dispatchReadyPath) ? fs.readFileSync(server.dispatchReadyPath, 'utf8').trim().split('\n').length : 0;
        if (seen >= sentCount) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    }
    const prompts = fs.readFileSync(server.dispatchReadyPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    assert.equal(prompts.length, 3, server.logs.join(''));
    for (const prompt of prompts) {
      assert.match(prompt, /User-configured Bot Instructions:[\s\S]*Answer as the fixture persona\./);
    }
  } finally {
    await stopServer(server);
  }
});

// With "Use the same rules for bots and agents" on, your bot chats get your
// one set of instructions; turning it off brings your old Bot Instructions back.
test('shared rules send your instructions to your bots, and turning them off restores the bot text', async () => {
  const preloadScript = `
const fs = require('node:fs');
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.startHermesGatewayRuntime = async () => {};
inference.closeHermesGatewayRuntime = async () => {};
inference.runInferenceViaHermesGateway = async ({ seedMessages }) => {
  fs.appendFileSync(process.env.MIAOS_TEST_GATE_READY, JSON.stringify(seedMessages[0].content) + '\\n');
  return { text: 'Fixture bot reply' };
};
`;
  const server = await startServer({ preloadScript });
  try {
    const cookie = await loginAsBootAdmin(server);
    const headers = { cookie, 'content-type': 'application/json', 'x-miaos-workspace': 'solo' };
    const save = (body) => fetch(`${server.origin}/api/settings/instructions`, { method: 'POST', headers, body: JSON.stringify(body) });
    assert.equal((await save({ agent: 'Agent fixture rules.', bot: 'Bot fixture rules.' })).status, 200);
    assert.equal((await save({ agent: 'Agent fixture rules.', bot: 'Bot fixture rules.', shared: 'yes' })).status, 400);
    const sharedOn = await save({ agent: 'Agent fixture rules.', bot: 'Bot fixture rules.', shared: true });
    assert.equal(sharedOn.status, 200);
    assert.deepEqual((await sharedOn.json()).instructions,
      { agent: 'Agent fixture rules.', bot: 'Bot fixture rules.', askBeforeDo: true, shared: true });

    const created = await fetch(`${server.origin}/api/bots`, {
      method: 'POST', headers,
      body: JSON.stringify({ name: 'Shared Rules Fixture', instructions: 'Fixture brief.', model: 'fixture-model', status: 'draft', automations: [], departments: [] }),
    });
    assert.equal(created.status, 201);
    const bot = (await created.json()).bot;
    const made = await fetch(`${server.origin}/api/conversations?workspace=solo`, {
      method: 'POST', headers, body: JSON.stringify({ type: 'bot', name: bot.name, metadata: { botId: bot.id, departments: [] } }),
    });
    assert.ok(made.status === 201 || made.status === 200, await made.clone().text());
    const chatId = (await made.json()).conversation.id;
    let sentCount = 0;
    const ask = async () => {
      const sent = await fetch(`${server.origin}/api/conversations/${chatId}/events?workspace=solo`, {
        method: 'POST', headers, body: JSON.stringify({ content: { text: 'Who are you?' }, clientIdempotencyKey: `shared-${sentCount}` }),
      });
      assert.equal(sent.status, 201, await sent.clone().text());
      sentCount += 1;
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const seen = fs.existsSync(server.dispatchReadyPath) ? fs.readFileSync(server.dispatchReadyPath, 'utf8').trim().split('\n').length : 0;
        if (seen >= sentCount) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const prompts = fs.readFileSync(server.dispatchReadyPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      assert.equal(prompts.length, sentCount, server.logs.join(''));
      return prompts[sentCount - 1];
    };
    const sharedPrompt = await ask();
    assert.match(sharedPrompt, /User-configured Bot Instructions:[\s\S]*Agent fixture rules\./);
    assert.doesNotMatch(sharedPrompt, /Bot fixture rules\./);

    // Turning it off brings the old bot text back untouched.
    assert.equal((await save({ agent: 'Agent fixture rules.', bot: 'Bot fixture rules.', shared: false })).status, 200);
    const settings = await (await fetch(`${server.origin}/api/settings`, { headers })).json();
    assert.equal(settings.instructions.bot, 'Bot fixture rules.');
    assert.equal(settings.instructions.shared, false);
    const separatePrompt = await ask();
    assert.match(separatePrompt, /User-configured Bot Instructions:[\s\S]*Bot fixture rules\./);
    assert.doesNotMatch(separatePrompt, /Agent fixture rules\./);
  } finally {
    await stopServer(server);
  }
});

test('your own Solo bot can be changed while a company is open, and no one else\'s', async () => {
  const server = await startServer({ seedRows: [{ email: 'solo-owner@example.com', password: 'another-horse-battery', role: 'member' }] });
  try {
    const owner = await login(server.origin, 'solo-owner@example.com', 'another-horse-battery');
    assert.equal(owner.response.status, 200);
    const company = `hub_${'b'.repeat(32)}`;
    const asOwner = (workspace) => ({ cookie: owner.cookie, 'content-type': 'application/json', 'x-miaos-workspace': workspace });
    const created = await fetch(`${server.origin}/api/bots`, {
      method: 'POST', headers: asOwner('solo'),
      body: JSON.stringify({ name: 'Solo Color Fixture', instructions: 'Solo fixture instructions.',
        model: 'fixture-model', status: 'draft', automations: [], departments: [] }),
    });
    assert.equal(created.status, 201);
    const createdBody = await created.json();
    const bot = createdBody.bot || createdBody;
    assert.equal(bot.workspaceId, 'solo');

    const saved = await fetch(`${server.origin}/api/bots/${bot.id}`, {
      method: 'PUT', headers: asOwner(company), body: JSON.stringify({ avatarColor: '#2a9d8f' }),
    });
    assert.equal(saved.status, 200, await saved.clone().text());
    const reread = await fetch(`${server.origin}/api/bots/${bot.id}`, { headers: asOwner(company) });
    assert.equal(reread.status, 200);
    const stored = (await reread.json()).bot;
    assert.equal(stored.avatarColor, '#2a9d8f');
    assert.equal(stored.workspaceId, 'solo', 'saving does not move the bot into the company');

    // The company's list still holds only company bots.
    const listed = await (await fetch(`${server.origin}/api/bots`, { headers: asOwner(company) })).json();
    assert.ok(!listed.bots.some((entry) => entry.id === bot.id));

    // Someone else naming a company, even an admin, still cannot see it.
    const other = { cookie: await loginAsBootAdmin(server), 'content-type': 'application/json', 'x-miaos-workspace': company };
    assert.equal((await fetch(`${server.origin}/api/bots/${bot.id}`, { headers: other })).status, 404);
    const refused = await fetch(`${server.origin}/api/bots/${bot.id}`, {
      method: 'PUT', headers: other, body: JSON.stringify({ avatarColor: '#e76f51' }),
    });
    assert.equal(refused.status, 404);
    assert.equal((await fetch(`${server.origin}/api/bots/${bot.id}`, { method: 'DELETE', headers: other })).status, 404);
  } finally {
    await stopServer(server);
  }
});

test('relative STATIC_DIR serves the standalone admin page', async () => {
  const server = await startServer({ extraEnv: { STATIC_DIR: '../frontend' } });
  try {
    const response = await fetch(`${server.origin}/admin`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /<title>Mia · Admin<\/title>/);
  } finally {
    await stopServer(server);
  }
});

test('configured production Clerk origin reaches the CSP header and served index meta', async () => {
  const clerkHost = 'clerk.example.com';
  const server = await startServer({ extraEnv: {
    STATIC_DIR: '../frontend',
    CLERK_PUBLISHABLE_KEY: `${['pk', 'live'].join('_')}_${Buffer.from(`${clerkHost}$`).toString('base64url')}`,
    CLERK_JWT_KEY: 'public-key-fixture',
    CLERK_ISSUER: `https://${clerkHost}`,
  } });
  try {
    for (const pathname of ['/', '/index.html']) {
      const response = await fetch(`${server.origin}${pathname}`);
      assert.equal(response.status, 200);
      const header = response.headers.get('content-security-policy') || '';
      assert.match(header, /connect-src[^;]* https:\/\/clerk\.example\.com(?:;|$)/);
      const html = await response.text();
      const meta = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"\s*\/>/i);
      assert.ok(meta, 'served index keeps an enforcing CSP meta tag');
      assert.equal(meta[1], header);
    }
  } finally {
    await stopServer(server);
  }
});

test('authenticated user roster returns only active same-domain peers', async () => {
  const server = await startServer({
    seedRows: [
      { email: 'teammate@example.com', password: 'teammate-horse-battery', role: 'member' },
      { email: 'disabled@example.com', password: 'disabled-horse-battery', role: 'member', disabled: true },
      { email: 'outside@other.test', password: 'outside-horse-battery', role: 'member' },
      { email: 'service-account@example.test', password: 'service-horse-battery', role: 'member' },
    ],
  });
  try {
    const anonymous = await fetch(`${server.origin}/api/users`);
    assert.equal(anonymous.status, 401);
    const cookie = await loginAsBootAdmin(server);
    const response = await fetch(`${server.origin}/api/users`, { headers: { cookie } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await response.json(), {
      users: [{ email: 'teammate@example.com', displayName: 'Test User', initials: 'TU' }],
    });
  } finally {
    await stopServer(server);
  }
});

test('multiplayer bots are shared but owner-controlled while each user gets one private Mia', async () => {
  const botOwner = { email: 'bot-owner@example.com', password: 'owner-horse-battery', role: 'member' };
  const teammate = { email: 'teammate@example.com', password: 'teammate-horse-battery', role: 'member' };
  const server = await startServer({ seedRows: [
    botOwner,
    teammate,
    { email: 'disabled@example.com', password: 'disabled-horse-battery', role: 'member', disabled: true },
    { email: 'outside@other.test', password: 'outside-horse-battery', role: 'member' },
  ] });
  try {
    const adminCookie = await loginAsBootAdmin(server);
    const ownerLogin = await login(server.origin, botOwner.email, botOwner.password);
    const teammateLogin = await login(server.origin, teammate.email, teammate.password);
    assert.equal(ownerLogin.response.status, 200);
    assert.equal(teammateLogin.response.status, 200);

    const createBot = await fetch(`${server.origin}/api/bots`, {
      method: 'POST',
      headers: { cookie: ownerLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Shared Research', instructions: 'Research one bounded task.', model: 'test-model' }),
    });
    assert.equal(createBot.status, 201);
    const bot = (await createBot.json()).bot;
    assert.equal(bot.owner, botOwner.email);

    const teammateBots = await (await fetch(`${server.origin}/api/bots`, { headers: { cookie: teammateLogin.cookie } })).json();
    assert.equal(teammateBots.bots.some((candidate) => candidate.id === bot.id), true);
    const teammateConversations = await (await fetch(`${server.origin}/api/conversations`, { headers: { cookie: teammateLogin.cookie } })).json();
    const sharedBotConversation = teammateConversations.conversations.find((conversation) =>
      conversation.type === 'bot' && conversation.metadata.botId === bot.id
    );
    assert.ok(sharedBotConversation);
    const sharedBotMembers = await (await fetch(
      `${server.origin}/api/conversations/${sharedBotConversation.id}/members`,
      { headers: { cookie: teammateLogin.cookie } }
    )).json();
    assert.deepEqual(
      sharedBotMembers.members
        .filter((member) => member.principalType === 'user')
        .map((member) => member.principalId)
        .sort(),
      [BOOT_ADMIN.email, botOwner.email, teammate.email].sort()
    );

    const staleMemberDb = new Database(server.dbPath);
    const staleMemberAt = new Date().toISOString();
    staleMemberDb.prepare(
      `INSERT INTO conversation_members
         (company_id, conversation_id, principal_id, principal_type, role, state, joined_at, updated_at, metadata)
       VALUES (?, ?, ?, 'user', 'member', 'active', ?, ?, '{}')`
    ).run(sharedBotConversation.companyId, sharedBotConversation.id, 'removed-user@example.com', staleMemberAt, staleMemberAt);
    staleMemberDb.close();

    const createChannel = await fetch(`${server.origin}/api/conversations`, {
      method: 'POST',
      headers: { cookie: ownerLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'channel', name: 'Shared channel' }),
    });
    assert.equal(createChannel.status, 201);
    const channel = (await createChannel.json()).conversation;
    const channelMembers = await (await fetch(
      `${server.origin}/api/conversations/${channel.id}/members`,
      { headers: { cookie: ownerLogin.cookie } }
    )).json();
    assert.deepEqual(
      channelMembers.members
        .filter((member) => member.principalType === 'user')
        .map((member) => member.principalId)
        .sort(),
      [BOOT_ADMIN.email, botOwner.email, teammate.email].sort()
    );
    assert.equal(channelMembers.members.some((member) => member.principalType === 'agent'), false);

    const createPrivateChannel = await fetch(`${server.origin}/api/conversations`, {
      method: 'POST',
      headers: { cookie: ownerLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'channel', name: 'Private channel', metadata: { visibility: 'private' } }),
    });
    assert.equal(createPrivateChannel.status, 201);
    const privateChannel = (await createPrivateChannel.json()).conversation;
    const privateMembers = await (await fetch(
      `${server.origin}/api/conversations/${privateChannel.id}/members`,
      { headers: { cookie: ownerLogin.cookie } }
    )).json();
    assert.deepEqual(
      privateMembers.members
        .filter((member) => member.principalType === 'user')
        .map((member) => member.principalId),
      [botOwner.email]
    );
    const addPrivateTeammate = await fetch(`${server.origin}/api/conversations/${privateChannel.id}/members`, {
      method: 'POST',
      headers: { cookie: ownerLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ principalId: teammate.email, principalType: 'user', role: 'member' }),
    });
    assert.equal(addPrivateTeammate.status, 201);
    const privateMembersAfterRead = await (await fetch(
      `${server.origin}/api/conversations/${privateChannel.id}/members`,
      { headers: { cookie: teammateLogin.cookie } }
    )).json();
    assert.deepEqual(
      privateMembersAfterRead.members
        .filter((member) => member.principalType === 'user')
        .map((member) => member.principalId),
      [botOwner.email, teammate.email]
    );
    const injectPrivateMia = await fetch(`${server.origin}/api/conversations/${channel.id}/members`, {
      method: 'POST',
      headers: { cookie: ownerLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ principalId: 'gateway', principalType: 'agent', role: 'agent' }),
    });
    assert.equal(injectPrivateMia.status, 400);

    const deniedMutation = await fetch(`${server.origin}/api/bots/${bot.id}`, {
      method: 'PUT',
      headers: { cookie: teammateLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Hijacked' }),
    });
    assert.equal(deniedMutation.status, 404);
    let ownerMutation;
    try {
      ownerMutation = await fetch(`${server.origin}/api/bots/${bot.id}`, {
        method: 'PUT',
        headers: { cookie: ownerLogin.cookie, 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'Owner Updated' }),
      });
    } catch (error) {
      throw new Error(`owner mutation failed: ${error.message}\n${server.logs.join('')}`);
    }
    assert.equal(ownerMutation.status, 200);
    const reconciledBotMembers = await (await fetch(
      `${server.origin}/api/conversations/${sharedBotConversation.id}/members`,
      { headers: { cookie: ownerLogin.cookie } }
    )).json();
    assert.equal(reconciledBotMembers.members.some((member) => member.principalId === 'removed-user@example.com'), false);
    const adminMutation = await fetch(`${server.origin}/api/bots/${bot.id}`, {
      method: 'PUT',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Admin Updated' }),
    });
    assert.equal(adminMutation.status, 200);

    const createMia = (cookie, name = 'Mia', agentId = 'gateway') => fetch(`${server.origin}/api/conversations`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'agent', name, metadata: { agentId } }),
    }).then(async (response) => ({ response, body: await response.json() }));
    const ownerMia = await createMia(ownerLogin.cookie);
    const ownerAlternate = await createMia(ownerLogin.cookie, 'Second Mia', 'another-agent');
    const teammateMia = await createMia(teammateLogin.cookie);
    assert.equal(ownerMia.response.status, 201);
    assert.equal(ownerAlternate.body.conversation.id, ownerMia.body.conversation.id);
    assert.equal(ownerAlternate.body.conversation.name, 'Mia');
    assert.equal(teammateMia.response.status, 201);
    assert.notEqual(teammateMia.body.conversation.id, ownerMia.body.conversation.id);

    const ownerAgents = await (await fetch(`${server.origin}/api/agents`, { headers: { cookie: ownerLogin.cookie } })).json();
    const teammateAgents = await (await fetch(`${server.origin}/api/agents`, { headers: { cookie: teammateLogin.cookie } })).json();
    assert.deepEqual(ownerAgents.agents.map((agent) => agent.conversationId), [ownerMia.body.conversation.id]);
    assert.deepEqual(teammateAgents.agents.map((agent) => agent.conversationId), [teammateMia.body.conversation.id]);
    assert.equal(ownerAgents.agents[0].private, true);

    const ownerConversationList = await (await fetch(`${server.origin}/api/conversations`, { headers: { cookie: ownerLogin.cookie } })).json();
    assert.equal(ownerConversationList.conversations.filter((conversation) => conversation.type === 'agent').length, 1);
    assert.equal(ownerConversationList.conversations.some((conversation) => conversation.id === teammateMia.body.conversation.id), false);
    const crossOwnerRead = await fetch(`${server.origin}/api/conversations/${teammateMia.body.conversation.id}`, { headers: { cookie: ownerLogin.cookie } });
    assert.equal(crossOwnerRead.status, 403);
  } finally {
    await stopServer(server);
  }
});

test('no-auth preview owner can open the admin overview without a users row', async () => {
  const owner = 'preview-owner@example.com';
  const server = await startServer({
    includeBootAdmin: false,
    extraEnv: {
      MIAOS_NO_AUTH: '1',
      ADMIN_EMAILS: owner,
      STATIC_DIR: '../frontend',
    },
  });
  try {
    const page = await fetch(`${server.origin}/admin`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>Mia · Admin<\/title>/);

    const me = await fetch(`${server.origin}/api/me`);
    assert.equal(me.status, 200);
    assert.deepEqual(await me.json(), {
      email: owner,
      displayName: null,
      initials: null,
      role: 'admin',
      isAdmin: true,
    });

    const overview = await fetch(`${server.origin}/api/admin/overview`);
    assert.equal(overview.status, 200);
    assert.equal((await overview.json()).instance.domains.includes('example.com'), true);

  } finally {
    await stopServer(server);
  }
});

test('local OSS profile is durable and editable without a user-supplied email', async () => {
  const server = await startServer({
    includeBootAdmin: false,
    extraEnv: {
      MIAOS_NO_AUTH: '1',
      MIAOS_LOCAL_PROFILE: '1',
      INSTANCE_DOMAINS: 'localhost',
      ADMIN_EMAILS: '',
      STATIC_DIR: '../frontend',
    },
  });
  try {
    const initial = await fetch(`${server.origin}/api/me`);
    assert.equal(initial.status, 200);
    assert.deepEqual(await initial.json(), {
      email: 'local-user@localhost',
      displayName: 'Local user',
      initials: 'LU',
      role: 'admin',
      isAdmin: true,
      localProfile: true,
    });

    const update = await fetch(`${server.origin}/api/me`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', origin: server.origin },
      body: JSON.stringify({ displayName: 'Example User', initials: 'EU' }),
    });
    assert.equal(update.status, 200);
    assert.deepEqual(await update.json(), {
      email: 'local-user@localhost',
      displayName: 'Example User',
      initials: 'EU',
      localProfile: true,
    });

    const persisted = await fetch(`${server.origin}/api/me`);
    const persistedBody = await persisted.json();
    assert.equal(persistedBody.displayName, 'Example User');
    assert.equal(persistedBody.initials, 'EU');
  } finally {
    await stopServer(server);
  }
});

test('bootstrap promotes ADMIN_EMAILS on startup; requireAdmin 403s a plain member; last-admin protections hold', async () => {
  const server = await startServer({ seedRows: [{ email: 'plain-member@example.com', password: 'another-horse-battery', role: 'member' }] });
  try {
    const adminCookie = await loginAsBootAdmin(server);
    const meAdmin = await (await fetch(`${server.origin}/api/me`, { headers: { cookie: adminCookie } })).json();
    assert.equal(meAdmin.role, 'admin');
    assert.equal(meAdmin.isAdmin, true);

    const overview = await fetch(`${server.origin}/api/admin/overview`, { headers: { cookie: adminCookie } });
    assert.equal(overview.status, 200);
    const overviewBody = await overview.json();
    assert.equal(overviewBody.counts.users, 2);
    assert.equal(overviewBody.counts.admins, 1);
    assert.equal(overviewBody.health.db, 'ok');
    assert.ok(overviewBody.instance.domains.includes('example.com'));

    // A non-admin gets 403 from admin routes.
    const memberLogin = await login(server.origin, 'plain-member@example.com', 'another-horse-battery');
    assert.equal(memberLogin.response.status, 200);
    assert.equal((await fetch(`${server.origin}/api/admin/overview`, { headers: { cookie: memberLogin.cookie } })).status, 403);
    assert.equal((await fetch(`${server.origin}/api/admin/users`, { headers: { cookie: memberLogin.cookie } })).status, 403);

    // The sole admin cannot demote or disable themself.
    const demoteSelf = await fetch(`${server.origin}/api/admin/users/${BOOT_ADMIN.email}`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'member' }),
    });
    assert.equal(demoteSelf.status, 400);
    const disableSelf = await fetch(`${server.origin}/api/admin/users/${BOOT_ADMIN.email}`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ disabled: true }),
    });
    assert.equal(disableSelf.status, 400);

    // Promote the second user; demoting the first admin is now fine.
    const promote = await fetch(`${server.origin}/api/admin/users/plain-member@example.com`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'admin' }),
    });
    assert.equal(promote.status, 200);
    const demoteNowOk = await fetch(`${server.origin}/api/admin/users/${BOOT_ADMIN.email}`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'member' }),
    });
    assert.equal(demoteNowOk.status, 200);
  } finally {
    await stopServer(server);
  }
});

test('zero-admin fallback promotes the first user row when ADMIN_EMAILS matches nobody', async () => {
  const server = await startServer({
    extraEnv: { ADMIN_EMAILS: 'nobody-matches@example.com' },
    seedRows: [{ email: 'second-user@example.com', password: 'second-horse-battery', role: 'member' }],
  });
  try {
    // boot-admin@example.com was inserted first (rowid order), so it's the
    // one promoted by the zero-admins fallback, not second-user.
    const cookie = await loginAsBootAdmin(server);
    const overview = await fetch(`${server.origin}/api/admin/overview`, { headers: { cookie } });
    assert.equal(overview.status, 200);
    assert.equal((await overview.json()).counts.admins, 1);
  } finally {
    await stopServer(server);
  }
});

test('permission policy is admin-only and writes advance the shared state version', async () => {
  const server = await startServer({ seedRows: [{ email: 'plain-member@example.com', password: 'another-horse-battery', role: 'member' }] });
  try {
    const adminCookie = await loginAsBootAdmin(server);
    const memberLogin = await login(server.origin, 'plain-member@example.com', 'another-horse-battery');
    assert.equal(memberLogin.response.status, 200);
    const createBot = await fetch(`${server.origin}/api/bots`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Research Bot', instructions: 'Research one bounded task.', model: 'test-model' }),
    });
    assert.equal(createBot.status, 201);
    const bot = (await createBot.json()).bot;

    assert.equal((await fetch(`${server.origin}/api/permissions`, { headers: { cookie: memberLogin.cookie } })).status, 403);
    assert.equal(
      (await fetch(`${server.origin}/api/bots/${bot.id}/permissions`, { headers: { cookie: memberLogin.cookie } })).status,
      403
    );

    const beforeVersion = await (await fetch(`${server.origin}/api/state/version`, { headers: { cookie: adminCookie } })).json();
    const write = await fetch(`${server.origin}/api/permissions`, {
      method: 'PUT',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        grants: [{ subjectType: 'bot', subjectKey: bot.id, resource: 'Files', level: 'write' }],
      }),
    });
    assert.equal(write.status, 200);
    assert.equal((await write.json()).grants.some((grant) => grant.subjectKey === bot.id && grant.level === 'write'), true);

    const read = await fetch(`${server.origin}/api/bots/${bot.id}/permissions`, { headers: { cookie: adminCookie } });
    assert.equal(read.status, 200);
    assert.equal((await read.json()).permissions.find((permission) => permission.resource === 'Files').level, 'write');

    const afterVersion = await (await fetch(`${server.origin}/api/state/version`, { headers: { cookie: adminCookie } })).json();
    assert.ok(afterVersion.version > beforeVersion.version);
  } finally {
    await stopServer(server);
  }
});

test('disabled users are rejected at login and their existing sessions stop working', async () => {
  const server = await startServer({ seedRows: [{ email: 'toggle@example.com', password: 'toggle-horse-battery', role: 'member' }] });
  try {
    const adminCookie = await loginAsBootAdmin(server);

    const first = await login(server.origin, 'toggle@example.com', 'toggle-horse-battery');
    assert.equal(first.response.status, 200);
    assert.equal((await fetch(`${server.origin}/api/me`, { headers: { cookie: first.cookie } })).status, 200);

    const disable = await fetch(`${server.origin}/api/admin/users/toggle@example.com`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ disabled: true }),
    });
    assert.equal(disable.status, 200);

    assert.equal((await fetch(`${server.origin}/api/me`, { headers: { cookie: first.cookie } })).status, 401);

    const relogin = await login(server.origin, 'toggle@example.com', 'toggle-horse-battery');
    assert.equal(relogin.response.status, 401);
  } finally {
    await stopServer(server);
  }
});

test('global inference settings require an admin browser session', async () => {
  const server = await startServer({ seedRows: [{ email: 'settings-member@example.com', password: 'settings-member-password', role: 'member' }] });
  try {
    const adminCookie = await loginAsBootAdmin(server);
    const memberLogin = await login(server.origin, 'settings-member@example.com', 'settings-member-password');
    assert.equal(memberLogin.response.status, 200);

    const memberKey = await fetch(`${server.origin}/api/settings/key`, {
      method: 'POST',
      headers: { cookie: memberLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'member-must-not-write' }),
    });
    assert.equal(memberKey.status, 403);

    const adminKey = await fetch(`${server.origin}/api/settings/key`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ key: '' }),
    });
    assert.equal(adminKey.status, 200);

    const memberGuardrails = await fetch(`${server.origin}/api/settings/guardrails`, {
      method: 'POST',
      headers: { cookie: memberLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ shareFullRecords: true }),
    });
    assert.equal(memberGuardrails.status, 403);
  } finally {
    await stopServer(server);
  }
});

test('process-global provider mutations require an admin browser session', async () => {
  const server = await startServer({ seedRows: [{ email: 'provider-member@example.com', password: 'provider-member-password', role: 'member' }] });
  try {
    const memberLogin = await login(server.origin, 'provider-member@example.com', 'provider-member-password');
    assert.equal(memberLogin.response.status, 200);
    const headers = { cookie: memberLogin.cookie, 'content-type': 'application/json' };

    const authStart = await fetch(`${server.origin}/api/settings/harness/auth/start`, {
      method: 'POST', headers, body: JSON.stringify({ provider: 'openai-codex' }),
    });
    assert.equal(authStart.status, 403);
    const authLogout = await fetch(`${server.origin}/api/settings/harness/auth/logout`, {
      method: 'POST', headers, body: JSON.stringify({ provider: 'openai-codex' }),
    });
    assert.equal(authLogout.status, 403);
    const authComplete = await fetch(`${server.origin}/api/settings/harness/auth/complete`, {
      method: 'POST', headers, body: JSON.stringify({ provider: 'openai-codex', code: 'one-time-code' }),
    });
    assert.equal(authComplete.status, 403);
    const authCancel = await fetch(`${server.origin}/api/settings/harness/auth/cancel`, {
      method: 'POST', headers, body: JSON.stringify({ provider: 'openai-codex' }),
    });
    assert.equal(authCancel.status, 403);
    const apiKey = await fetch(`${server.origin}/api/settings/harness/api-key`, {
      method: 'POST', headers, body: JSON.stringify({ provider: 'openai-api', apiKey: 'member-must-not-write' }),
    });
    assert.equal(apiKey.status, 403);
    const authRedirect = await fetch(`${server.origin}/api/settings/harness/auth/redirect?provider=openai-codex`, {
      headers: { cookie: memberLogin.cookie }, redirect: 'manual',
    });
    assert.equal(authRedirect.status, 403);
  } finally {
    await stopServer(server);
  }
});

test('provider re-key does not report success when managed profile cleanup is unsafe', async () => {
  const fixtureDir = await mkdtemp(path.join(os.tmpdir(), 'miaos-rekey-cli-'));
  const invoked = path.join(fixtureDir, 'key-add-invoked');
  const hermesFixture = path.join(fixtureDir, 'hermes-fixture');
  fs.writeFileSync(hermesFixture,
    `#!/usr/bin/env node\nif (process.argv[2] === 'auth' && process.argv[3] === 'add') require('node:fs').writeFileSync(${JSON.stringify(invoked)}, 'invoked');\n`,
    { mode: 0o700 });
  const server = await startServer({ extraEnv: { HERMES_BIN: hermesFixture } });
  try {
    const cookie = await loginAsBootAdmin(server);
    const profile = path.join(server.tempDir, 'hermes', 'profiles', 'miaos-agent-runtime');
    fs.mkdirSync(profile, { recursive: true });
    fs.writeFileSync(path.join(profile, 'config.yaml'), '# Managed by Mia. Runtime permissions are app-owned.');
    const foreign = path.join(server.tempDir, 'foreign-auth.json');
    fs.writeFileSync(foreign, JSON.stringify({ credential_pool: { 'openai-api': [{ id: 'independent' }] } }));
    const auth = path.join(profile, 'auth.json');
    if (fs.existsSync(auth)) fs.rmSync(auth);
    fs.symlinkSync(foreign, auth);

    const response = await fetch(`${server.origin}/api/settings/harness/api-key`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'openai-api', apiKey: 'fixture-provider-key' }),
    });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.match(body.error, /could not safely update stored provider credentials/i);
    assert.doesNotMatch(JSON.stringify(body), /foreign-auth|fixture-provider-key|independent/);
    assert.equal(fs.existsSync(invoked), false, 'unsafe profile is rejected before Hermes stores the new key');
    assert.deepEqual(JSON.parse(fs.readFileSync(foreign, 'utf8')).credential_pool['openai-api'], [{ id: 'independent' }]);

    fs.unlinkSync(auth);
    const rootAuth = path.join(server.tempDir, 'hermes', 'auth.json');
    const originalRoot = fs.existsSync(rootAuth) ? fs.readFileSync(rootAuth, 'utf8') : null;
    if (fs.existsSync(rootAuth)) fs.unlinkSync(rootAuth);
    fs.symlinkSync(foreign, rootAuth);
    const rootResponse = await fetch(`${server.origin}/api/settings/harness/api-key`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'openai-api', apiKey: 'fixture-provider-key' }),
    });
    assert.equal(rootResponse.status, 502);
    assert.equal(fs.existsSync(invoked), false, 'unsafe root auth is rejected before Hermes stores the new key');
    assert.deepEqual(JSON.parse(fs.readFileSync(foreign, 'utf8')).credential_pool['openai-api'], [{ id: 'independent' }]);
    fs.unlinkSync(rootAuth);
    if (originalRoot !== null) fs.writeFileSync(rootAuth, originalRoot);
  } finally {
    await stopServer(server);
    await rm(fixtureDir, { recursive: true, force: true });
  }
});

test('Mia Router failures reach the local-profile UI as a safe reason', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const issuer = 'https://router-fixture.clerk.test';
  const publishableKey = `pk_test_${Buffer.from('router-fixture.clerk.test$').toString('base64url')}`;
  const privateRouterDetail = 'router-private-detail-canary';
  const forbiddenRouterDetail = 'router-forbidden-detail-canary';
  let invalidProvisionResolve;
  let successfulProvisionResolve;
  const invalidProvisionRequest = new Promise((resolve) => { invalidProvisionResolve = resolve; });
  const successfulProvisionRequest = new Promise((resolve) => { successfulProvisionResolve = resolve; });
  let provisionCount = 0;
  const router = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    const record = {
      authorization: request.headers.authorization,
      body,
    };
    provisionCount += 1;
    if (provisionCount === 1) {
      invalidProvisionResolve(record);
      response.writeHead(401, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'invalid session token', detail: privateRouterDetail }));
      return;
    }
    if (provisionCount === 2) {
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'not authorized', detail: forbiddenRouterDetail }));
      return;
    }
    successfulProvisionResolve(record);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ key: 'fixture-router-key-never-return-this' }));
  });
  await new Promise((resolve) => router.listen(0, '127.0.0.1', resolve));
  const routerPort = router.address().port;
  let server = null;
  try {
    const preloadScript = `
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.startHermesGatewayRuntime = async () => {};
inference.stopHermesGatewayRuntime = async () => {};
inference.withStoppedHermesGateway = async (operation) => ({ value: await operation(), runtimeReady: true, runtimeError: null });
inference.closeHermesGatewaySessions = async () => 0;
`;
    server = await startServer({
      preloadScript,
      extraEnv: {
        MIAOS_MANAGED_ROUTER_URL: `http://127.0.0.1:${routerPort}/provision`,
        CLERK_PUBLISHABLE_KEY: publishableKey,
        CLERK_JWT_KEY: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
        CLERK_ISSUER: issuer,
        MIAOS_LOCAL_PROFILE: '1',
        HERMES_BIN: '/usr/bin/true',
      },
    });
    const localCookie = await loginAsBootAdmin(server);
    const headers = { cookie: localCookie, 'content-type': 'application/json' };
    const disconnectedRouter = await fetch(`${server.origin}/api/settings/harness/auth/logout`, {
      method: 'POST', headers,
      body: JSON.stringify({ provider: 'openrouter' }),
    });
    assert.equal(disconnectedRouter.status, 200);
    const disconnected = await fetch(`${server.origin}/api/settings/harness/connected`, {
      method: 'POST', headers,
      body: JSON.stringify({ provider: 'managed-router' }),
    });
    assert.equal(disconnected.status, 409);
    assert.equal((await disconnected.json()).error, 'That provider is not connected yet.');

    const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({
      iss: issuer,
      sub: 'user_router_fixture',
      primaryEmail: 'router-fixture@example.com',
      fullName: 'Router Fixture',
      azp: server.origin,
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 60,
    })}`;
    const clerkToken = `${unsigned}.${crypto.sign('RSA-SHA256', Buffer.from(unsigned), privateKey).toString('base64url')}`;
    const clerkLogin = await fetch(`${server.origin}/api/clerk/session`, {
      method: 'POST',
      headers: { origin: server.origin, authorization: `Bearer ${clerkToken}` },
    });
    assert.equal(clerkLogin.status, 200, await clerkLogin.text());
    const clerkCookieHeader = clerkLogin.headers.get('set-cookie');
    assert.ok(clerkCookieHeader, 'Clerk login creates the local browser session');
    const clerkCookie = clerkCookieHeader.split(';', 1)[0];

    const routerRequest = await invalidProvisionRequest;
    assert.equal(routerRequest.authorization, `Bearer ${clerkToken}`);
    assert.deepEqual(JSON.parse(routerRequest.body), { action: 'provision' });

    let routerStatusBody = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const status = await fetch(`${server.origin}/api/settings/managed-router/status`, {
        headers: { cookie: clerkCookie },
      });
      routerStatusBody = await status.json();
      if (routerStatusBody.error) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(routerStatusBody.error, "Mia Router didn't accept your Mia sign-in. Sign out of Mia and sign in again.");
    assert.equal(routerStatusBody.errorCode, 'session_rejected');
    assert.doesNotMatch(JSON.stringify(routerStatusBody), /private-detail-canary/);
    assert.equal(JSON.stringify(routerStatusBody).includes(clerkToken), false);

    const connected = await fetch(`${server.origin}/api/settings/harness/connected`, {
      method: 'POST',
      headers: { cookie: clerkCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'managed-router' }),
    });
    const connectedBody = await connected.json();
    assert.equal(connected.status, 409);
    assert.equal(connectedBody.error, "Mia Router didn't accept your Mia sign-in. Sign out of Mia and sign in again.");
    assert.doesNotMatch(JSON.stringify(connectedBody), /private-detail-canary/);
    assert.equal(JSON.stringify(connectedBody).includes(clerkToken), false);
    assert.doesNotMatch(server.logs.join(''), /private-detail-canary/);
    assert.equal(server.logs.join('').includes(clerkToken), false);

    const forbiddenRetry = await fetch(`${server.origin}/api/settings/managed-router/provision`, {
      method: 'POST',
      headers: { cookie: clerkCookie, 'content-type': 'application/json' },
      body: '{}',
    });
    const forbiddenRetryBody = await forbiddenRetry.json();
    assert.equal(forbiddenRetry.status, 502);
    assert.equal(forbiddenRetryBody.error, "This account isn't allowed to use Mia Router.");
    assert.equal(forbiddenRetryBody.code, 'not_authorized');
    const forbiddenStatus = await fetch(`${server.origin}/api/settings/managed-router/status`, {
      headers: { cookie: clerkCookie },
    });
    assert.equal((await forbiddenStatus.json()).error, "This account isn't allowed to use Mia Router.");
    const forbiddenConnected = await fetch(`${server.origin}/api/settings/harness/connected`, {
      method: 'POST',
      headers: { cookie: clerkCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'managed-router' }),
    });
    assert.equal(forbiddenConnected.status, 409);
    assert.equal((await forbiddenConnected.json()).error, "This account isn't allowed to use Mia Router.");
    assert.doesNotMatch(server.logs.join(''), /forbidden-detail-canary/);
    assert.equal(server.logs.join('').includes(clerkToken), false);

    const retried = await fetch(`${server.origin}/api/settings/managed-router/provision`, {
      method: 'POST',
      headers: { cookie: clerkCookie, 'content-type': 'application/json' },
      body: '{}',
    });
    const retryBody = await retried.json();
    assert.equal(retried.status, 200, JSON.stringify(retryBody));
    assert.deepEqual(retryBody, { ok: true, provisioned: true });
    const successfulRequest = await successfulProvisionRequest;
    assert.equal(successfulRequest.authorization, `Bearer ${clerkToken}`);
    assert.deepEqual(JSON.parse(successfulRequest.body), { action: 'provision' });

    const provisionedStatus = await fetch(`${server.origin}/api/settings/managed-router/status`, {
      headers: { cookie: clerkCookie },
    });
    const provisionedStatusBody = await provisionedStatus.json();
    assert.equal(provisionedStatusBody.provisioned, true);
    assert.equal(provisionedStatusBody.error, null);
    assert.equal(provisionedStatusBody.errorCode, null);
    assert.doesNotMatch(JSON.stringify(provisionedStatusBody), /fixture-router-key-never-return-this/);
    const connectedAfterRetry = await fetch(`${server.origin}/api/settings/harness/connected`, {
      method: 'POST',
      headers: { cookie: clerkCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'managed-router' }),
    });
    assert.equal(connectedAfterRetry.status, 200, await connectedAfterRetry.text());
  } catch (error) {
    throw new Error(`${error.stack || error}\nBackend logs:\n${server ? server.logs.join('') : ''}`);
  } finally {
    if (server) await stopServer(server);
    await new Promise((resolve) => router.close(resolve));
  }
});

test('missing Claude Code shows an actionable page rather than a raw terminal error', async () => {
  const server = await startServer({ extraEnv: {
    HERMES_PYTHON: 'python3',
    CLAUDE_SUBSCRIPTION_DIRECTSDK_COMMAND: '/definitely/missing/claude',
  } });
  try {
    const cookie = await loginAsBootAdmin(server);
    const response = await fetch(`${server.origin}/api/settings/harness/auth/redirect?provider=claude-subscription-directsdk-experimental`, {
      headers: { cookie }, redirect: 'manual',
    });
    assert.equal(response.status, 409);
    assert.match(response.headers.get('content-type') || '', /text\/html/);
    const html = await response.text();
    assert.match(html, /Claude Desktop alone does not install the Claude Code command/);
    assert.match(html, /https:\/\/code\.claude\.com\/docs\/en\/setup/);
    assert.match(html, /restart Mia/i);
    assert.doesNotMatch(html, /npm install -g|CLAUDE_SUBSCRIPTION_DIRECTSDK_COMMAND/);
  } finally {
    await stopServer(server);
  }
});

test('Claude subscription starts the official CLI login once and completes without a terminal', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'miaos-claude-login-'));
  const claude = path.join(root, 'claude');
  const invocationLog = path.join(root, 'claude-invocations.log');
  const loggedIn = path.join(root, 'claude-logged-in');
  const firstChunkReady = path.join(root, 'claude-url-first-chunk');
  const releaseUrl = path.join(root, 'claude-url-release');
  const identityLog = path.join(root, 'claude-identity.log');
  fs.writeFileSync(claude, `#!/bin/sh
printf '%s\\n' "$*" >> "${invocationLog}"
printf '%s:%s\\n' "$USER" "$LOGNAME" >> "${identityLog}"
if [ "$1 $2" = "auth status" ]; then
  if [ -f "${loggedIn}" ]; then
    printf '%s\\n' '{"loggedIn":true,"subscriptionType":"pro"}'
  else
    printf '%s\\n' '{"loggedIn":false}'
  fi
  exit 0
fi
if [ "$1 $2 $3" = "auth login --claudeai" ]; then
  printf '%s\\n' 'Opening browser to sign in…'
  printf '%s' 'If the browser did not open, visit: https://claude.com/cai/oauth/authorize?code=true&sta'
  : > "${firstChunkReady}"
  while [ ! -f "${releaseUrl}" ]; do sleep 0.05; done
  printf '%s\\n' 'te=test-state'
  IFS= read -r code
  if [ "$code" = "fixture-completion-code#test-state" ]; then
    : > "${loggedIn}"
    exit 0
  fi
  exit 9
fi
exit 8
`, { mode: 0o700 });
  seedUsers(path.join(root, 'mia.db'), [{ ...BOOT_ADMIN, role: 'member' }]);
  const server = await startServer({
    existingRoot: root,
    extraEnv: {
      HERMES_PYTHON: 'python3',
      USER: 'mia-fixture-user',
      LOGNAME: 'mia-fixture-user',
      CLAUDE_SUBSCRIPTION_DIRECTSDK_COMMAND: claude,
      CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR: path.join(root, 'claude-config'),
    },
  });
  try {
    const cookie = await loginAsBootAdmin(server);
    const headers = { cookie, 'content-type': 'application/json' };
    const provider = 'claude-subscription-directsdk-experimental';
    // An expired credential can still report loggedIn:true; an explicit
    // reconnect must launch OAuth, not short-circuit on that cached status.
    fs.writeFileSync(loggedIn, 'cached status');
    const redirectPromise = fetch(`${server.origin}/api/settings/harness/auth/redirect?provider=${encodeURIComponent(provider)}&reauthenticate=true`, {
      headers: { cookie }, redirect: 'manual',
    });
    await waitForFile(firstChunkReady, server.child, server.logs);
    const partial = await fetch(`${server.origin}/api/settings/harness/auth`, { headers: { cookie } });
    const partialAuth = (await partial.json()).auth;
    assert.equal(partialAuth.state, 'starting');
    assert.equal(partialAuth.provider, provider);
    assert.equal(partialAuth.verificationUrl, null);
    fs.writeFileSync(releaseUrl, 'continue');
    const redirected = await redirectPromise;
    assert.ok(fs.readFileSync(identityLog, 'utf8').trim().split('\n')
      .every((identity) => identity === 'mia-fixture-user:mia-fixture-user'),
    'Claude login and status must use the same OS identity as inference');
    assert.equal(redirected.status, 302, await redirected.text());
    assert.match(redirected.headers.get('location') || '', /^https:\/\/claude\.com\/cai\/oauth\/authorize\?/);
    const start = await fetch(`${server.origin}/api/settings/harness/auth/start`, {
      method: 'POST', headers, body: JSON.stringify({ provider, reauthenticate: true }),
    });
    const started = await start.json();
    assert.equal(start.status, 200, JSON.stringify(started));
    assert.equal(started.auth.state, 'waiting');
    assert.match(started.auth.verificationUrl, /^https:\/\/claude\.com\/cai\/oauth\/authorize\?/);

    const duplicate = await fetch(`${server.origin}/api/settings/harness/auth/start`, {
      method: 'POST', headers, body: JSON.stringify({ provider, reauthenticate: true }),
    });
    assert.equal(duplicate.status, 200, await duplicate.text());
    assert.equal((fs.readFileSync(invocationLog, 'utf8').match(/auth login --claudeai/g) || []).length, 1);

    const incompletePaste = await fetch(`${server.origin}/api/settings/harness/auth/complete`, {
      method: 'POST', headers, body: JSON.stringify({ provider, code: 'fixture-completion-code' }),
    });
    assert.equal(incompletePaste.status, 409);
    const incompleteBody = await incompletePaste.json();
    assert.equal(incompleteBody.code, 'incomplete_code');
    assert.match(incompleteBody.error, /complete code.*#/);
    assert.doesNotMatch(incompleteBody.error, /expired/);
    for (const code of ['fixture-completion-code#', 'fixture#extra#state']) {
      const malformed = await fetch(`${server.origin}/api/settings/harness/auth/complete`, {
        method: 'POST', headers, body: JSON.stringify({ provider, code }),
      });
      assert.equal(malformed.status, 409);
      assert.equal((await malformed.json()).code, 'incomplete_code');
    }
    const staleManualPaste = await fetch(`${server.origin}/api/settings/harness/auth/complete`, {
      method: 'POST', headers, body: JSON.stringify({ provider, code: 'fixture-completion-code#old-state' }),
    });
    assert.equal(staleManualPaste.status, 409);
    const staleBody = await staleManualPaste.json();
    assert.equal(staleBody.code, 'state_mismatch');
    assert.match(staleBody.error, /Start again/);
    assert.doesNotMatch(staleBody.error, /expired|fixture-completion-code|old-state/);
    const staleCompletion = await fetch(`${server.origin}/api/settings/harness/auth/complete`, {
      method: 'POST', headers, body: JSON.stringify({ provider, code: 'fixture-completion-code#old-state', state: 'old-state' }),
    });
    assert.equal(staleCompletion.status, 409);
    const complete = await fetch(`${server.origin}/api/settings/harness/auth/complete`, {
      method: 'POST', headers, body: JSON.stringify({ provider, code: 'fixture-completion-code#test-state' }),
    });
    assert.equal(complete.status, 202, await complete.text());

    let auth = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await fetch(`${server.origin}/api/settings/harness/auth`, { headers: { cookie } });
      auth = (await response.json()).auth;
      if (auth.state === 'connected') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(auth && auth.state, 'connected');
    const selected = await fetch(`${server.origin}/api/settings/harness`, {
      method: 'POST', headers, body: JSON.stringify({ provider, model: null, fast: false, mode: 'solo' }),
    });
    const selectedBody = await selected.json();
    assert.equal(selected.status, 200, JSON.stringify(selectedBody));
    assert.equal(selectedBody.harness.model, 'claude-sonnet-5-5[1m]');
    const invalidModel = await fetch(`${server.origin}/api/settings/harness`, {
      method: 'POST', headers, body: JSON.stringify({ provider, model: 'not-a-claude-model', mode: 'solo' }),
    });
    assert.equal(invalidModel.status, 400, 'explicit unsupported models must remain rejected');
    assert.doesNotMatch(server.logs.join(''), /fixture-completion-code|test-state/);
  } finally {
    await stopServer(server);
  }
});

test('Claude subscription login can be cancelled and retried without duplicate children', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'miaos-claude-cancel-'));
  const claude = path.join(root, 'claude');
  const invocationLog = path.join(root, 'claude-invocations.log');
  fs.writeFileSync(claude, `#!/bin/sh
printf '%s\\n' "$*" >> "${invocationLog}"
if [ "$1 $2" = "auth status" ]; then printf '%s\\n' '{"loggedIn":false}'; exit 0; fi
if [ "$1 $2 $3" = "auth login --claudeai" ]; then
  printf '%s\\n' "https://claude.com/cai/oauth/authorize?state=cancel-fixture-$$"
  IFS= read -r code
  exit 9
fi
exit 8
`, { mode: 0o700 });
  seedUsers(path.join(root, 'mia.db'), [{ ...BOOT_ADMIN, role: 'member' }]);
  const server = await startServer({
    existingRoot: root,
    extraEnv: {
      HERMES_PYTHON: 'python3',
      CLAUDE_SUBSCRIPTION_DIRECTSDK_COMMAND: claude,
      CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR: path.join(root, 'claude-config'),
    },
  });
  try {
    const cookie = await loginAsBootAdmin(server);
    const headers = { cookie, 'content-type': 'application/json' };
    const provider = 'claude-subscription-directsdk-experimental';
    const start = () => fetch(`${server.origin}/api/settings/harness/auth/start`, {
      method: 'POST', headers, body: JSON.stringify({ provider }),
    });
    const first = await start();
    assert.equal(first.status, 200);
    const firstState = new URL((await first.json()).auth.verificationUrl).searchParams.get('state');
    assert.equal((await start()).status, 200);
    assert.equal((fs.readFileSync(invocationLog, 'utf8').match(/auth login --claudeai/g) || []).length, 1);

    const cancel = await fetch(`${server.origin}/api/settings/harness/auth/cancel`, {
      method: 'POST', headers, body: JSON.stringify({ provider }),
    });
    assert.equal(cancel.status, 200, await cancel.text());
    const cancelledState = await fetch(`${server.origin}/api/settings/harness/auth`, { headers: { cookie } });
    assert.equal((await cancelledState.json()).auth.state, 'idle');
    const afterCancel = await fetch(`${server.origin}/api/settings/harness/auth/complete`, {
      method: 'POST', headers, body: JSON.stringify({ provider, code: `fixture#${firstState}` }),
    });
    assert.equal(afterCancel.status, 409);
    assert.equal((await afterCancel.json()).code, 'no_active_flow');

    const second = await start();
    assert.equal(second.status, 200);
    const secondState = new URL((await second.json()).auth.verificationUrl).searchParams.get('state');
    assert.notEqual(secondState, firstState, 'restart creates a fresh CLI OAuth attempt');
    const oldCode = await fetch(`${server.origin}/api/settings/harness/auth/complete`, {
      method: 'POST', headers, body: JSON.stringify({ provider, code: `fixture#${firstState}` }),
    });
    assert.equal(oldCode.status, 409);
    assert.equal((await oldCode.json()).code, 'state_mismatch');
    assert.equal((fs.readFileSync(invocationLog, 'utf8').match(/auth login --claudeai/g) || []).length, 2);
    const invalid = await fetch(`${server.origin}/api/settings/harness/auth/complete`, {
      method: 'POST', headers, body: JSON.stringify({ provider, code: 'line-one\nline-two' }),
    });
    assert.equal(invalid.status, 400);
    const rejected = await fetch(`${server.origin}/api/settings/harness/auth/complete`, {
      method: 'POST', headers, body: JSON.stringify({ provider, code: `rejected-fixture-code#${secondState}` }),
    });
    assert.equal(rejected.status, 202);
    let failed = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await fetch(`${server.origin}/api/settings/harness/auth`, { headers: { cookie } });
      failed = (await response.json()).auth;
      if (failed.state === 'error') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(failed && failed.state, 'error');
    assert.equal((await start()).status, 200);
    assert.equal((fs.readFileSync(invocationLog, 'utf8').match(/auth login --claudeai/g) || []).length, 3);
  } finally {
    await stopServer(server);
  }
});

test('Claude short authorization links bind completion to the live attempt and leave OAuth validation to the CLI', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'miaos-claude-short-link-'));
  const claude = path.join(root, 'claude');
  const loggedIn = path.join(root, 'logged-in');
  fs.writeFileSync(claude, `#!/bin/sh
if [ "$1 $2" = "auth status" ]; then
  if [ -f "${loggedIn}" ]; then printf '%s\\n' '{"loggedIn":true}'; else printf '%s\\n' '{"loggedIn":false}'; fi
  exit 0
fi
if [ "$1 $2 $3" = "auth login --claudeai" ]; then
  printf '%s\\n' 'https://claude.ai/oauth/authorize?public-fixture-opaque-authorization-request'
  IFS= read -r code
  if [ "$code" = "public-fixture-code#public-fixture-state" ]; then : > "${loggedIn}"; exit 0; fi
  exit 9
fi
exit 8
`, { mode: 0o700 });
  seedUsers(path.join(root, 'mia.db'), [{ ...BOOT_ADMIN, role: 'member' }]);
  const server = await startServer({ existingRoot: root, extraEnv: {
    HERMES_PYTHON: 'python3', CLAUDE_SUBSCRIPTION_DIRECTSDK_COMMAND: claude,
    CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR: path.join(root, 'config'),
  } });
  try {
    const cookie = await loginAsBootAdmin(server);
    const headers = { cookie, 'content-type': 'application/json' };
    const provider = 'claude-subscription-directsdk-experimental';
    const post = (route, body) => fetch(`${server.origin}/api/settings/harness/auth/${route}`, {
      method: 'POST', headers, body: JSON.stringify({ provider, ...body }),
    });
    const begin = async () => {
      const response = await post('start', { reauthenticate: true });
      assert.equal(response.status, 200);
      const auth = (await response.json()).auth;
      assert.equal(auth.state, 'waiting');
      assert.ok(auth.attemptId);
      assert.equal(new URL(auth.verificationUrl).searchParams.has('state'), false);
      return auth;
    };
    const stateAfter = async (target) => {
      let auth;
      for (let i = 0; i < 100; i += 1) {
        auth = (await (await fetch(`${server.origin}/api/settings/harness/auth`, { headers: { cookie } })).json()).auth;
        if (auth.state === target) break;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal(auth.state, target);
    };
    const first = await begin();
    const code = 'public-fixture-code#public-fixture-state';
    for (const attemptId of [undefined, 'unrelated-attempt']) {
      const response = await post('complete', { code, attemptId });
      assert.equal(response.status, 409);
      assert.equal((await response.json()).code, 'state_mismatch');
    }
    assert.equal((await post('cancel', {})).status, 200);
    const second = await begin();
    assert.notEqual(second.attemptId, first.attemptId);
    assert.equal((await post('complete', { code, attemptId: first.attemptId })).status, 409);
    const rejected = await post('complete', { code: 'public-fixture-code#wrong-state', attemptId: second.attemptId });
    assert.equal(rejected.status, 202, 'only the matching live CLI receives the code');
    await stateAfter('error');
    assert.equal(fs.existsSync(loggedIn), false, 'CLI rejection cannot become connected');
    const third = await begin();
    const accepted = await post('complete', { code, attemptId: third.attemptId });
    assert.equal(accepted.status, 202);
    await stateAfter('connected');
    assert.doesNotMatch(server.logs.join(''), /public-fixture-code|public-fixture-state/);
  } finally { await stopServer(server); }
});

test('backend shutdown terminates an in-progress Claude login child', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'miaos-claude-shutdown-'));
  const claude = path.join(root, 'claude');
  const terminated = path.join(root, 'claude-terminated');
  fs.writeFileSync(claude, `#!/bin/sh
if [ "$1 $2" = "auth status" ]; then printf '%s\\n' '{"loggedIn":false}'; exit 0; fi
if [ "$1 $2 $3" = "auth login --claudeai" ]; then
  trap ': > "${terminated}"; exit 0' TERM INT
  printf '%s\\n' 'https://claude.com/cai/oauth/authorize?state=shutdown-fixture'
  while :; do sleep 1; done
fi
exit 8
`, { mode: 0o700 });
  seedUsers(path.join(root, 'mia.db'), [{ ...BOOT_ADMIN, role: 'member' }]);
  let server = await startServer({
    existingRoot: root,
    extraEnv: {
      HERMES_PYTHON: 'python3',
      CLAUDE_SUBSCRIPTION_DIRECTSDK_COMMAND: claude,
      CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR: path.join(root, 'claude-config'),
    },
  });
  try {
    const cookie = await loginAsBootAdmin(server);
    const provider = 'claude-subscription-directsdk-experimental';
    const started = await fetch(`${server.origin}/api/settings/harness/auth/start`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ provider }),
    });
    assert.equal(started.status, 200, await started.text());
    await stopServer(server, { preserve: true });
    server = null;
    for (let attempt = 0; attempt < 100 && !fs.existsSync(terminated); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(fs.existsSync(terminated), true, 'Claude auth child received SIGTERM');
  } finally {
    if (server) await stopServer(server, { preserve: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('Claude subscription disconnect persists across restart without logging out the external CLI', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'miaos-claude-disconnect-'));
  const claude = path.join(root, 'claude');
  const invocationLog = path.join(root, 'claude-invocations.log');
  fs.writeFileSync(claude, `#!/bin/sh
printf '%s\\n' "$*" >> "${invocationLog}"
if [ "$1 $2" = "auth status" ]; then
  printf '%s\\n' '{"loggedIn":true,"subscriptionType":"pro"}'
  exit 0
fi
exit 9
`, { mode: 0o700 });
  const extraEnv = {
    HERMES_PYTHON: 'python3',
    CLAUDE_SUBSCRIPTION_DIRECTSDK_COMMAND: claude,
    CLAUDE_SUBSCRIPTION_DIRECTSDK_CONFIG_DIR: path.join(root, 'claude-config'),
  };
  let first;
  let second;
  try {
    seedUsers(path.join(root, 'mia.db'), [{ ...BOOT_ADMIN, role: 'member' }]);
    first = await startServer({ existingRoot: root, extraEnv });
    const cookie = await loginAsBootAdmin(first);
    const headers = { cookie, 'content-type': 'application/json' };
    const provider = 'claude-subscription-directsdk-experimental';

    const connected = await fetch(`${first.origin}/api/settings/harness/auth/start`, {
      method: 'POST', headers, body: JSON.stringify({ provider }),
    });
    assert.equal(connected.status, 200, await connected.text());
    const selected = await fetch(`${first.origin}/api/settings/harness`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ provider, model: 'claude-sonnet-5-5[1m]', mode: 'solo' }),
    });
    assert.equal(selected.status, 200, await selected.text());

    const before = await fetch(`${first.origin}/api/settings/harness/auth/status`, { headers: { cookie } });
    assert.equal(before.status, 200);
    assert.equal((await before.json()).connections[provider], true);

    const disconnected = await fetch(`${first.origin}/api/settings/harness/auth/logout`, {
      method: 'POST', headers, body: JSON.stringify({ provider }),
    });
    const disconnectedBody = await disconnected.json();
    assert.equal(disconnected.status, 200, JSON.stringify(disconnectedBody));
    assert.equal(disconnectedBody.externalCredentialsPreserved, true);
    const after = await fetch(`${first.origin}/api/settings/harness/auth/status`, { headers: { cookie } });
    assert.equal((await after.json()).connections[provider], false);

    await stopServer(first, { preserve: true });
    first = null;
    second = await startServer({ existingRoot: root, extraEnv });
    const restartedCookie = await loginAsBootAdmin(second);
    const restarted = await fetch(`${second.origin}/api/settings/harness/auth/status`, {
      headers: { cookie: restartedCookie },
    });
    assert.equal(restarted.status, 200);
    assert.equal((await restarted.json()).connections[provider], false);
    assert.doesNotMatch(fs.readFileSync(invocationLog, 'utf8'), /auth logout/);
  } catch (error) {
    throw error;
  } finally {
    if (first) await stopServer(first, { preserve: true });
    if (second) await stopServer(second, { preserve: true });
    await rm(root, { recursive: true, force: true });
  }
});

test('bearer keys cannot reach administrative exports, credential controls, or local process controls', async () => {
  const server = await startServer({
    seedRows: [{ email: 'backup-member@example.com', password: 'backup-member-password', role: 'member' }],
  });
  try {
    const adminCookie = await loginAsBootAdmin(server);
    const memberLogin = await login(server.origin, 'backup-member@example.com', 'backup-member-password');
    assert.equal(memberLogin.response.status, 200);
    assert.equal((await fetch(`${server.origin}/api/backup`, { headers: { cookie: memberLogin.cookie } })).status, 403);
    const createdKey = await fetch(`${server.origin}/api/keys`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'security-boundary-test' }),
    });
    assert.equal(createdKey.status, 201);
    const { key } = await createdKey.json();
    const bearer = { authorization: `Bearer ${key}` };

    const unknownLink = '/api/apps/links/unknown-link';
    for (const route of [`${unknownLink}/server`, `${unknownLink}/stop`]) {
      const method = route.endsWith('/stop') ? 'POST' : 'GET';
      assert.equal((await fetch(`${server.origin}${route}`, { method, headers: bearer })).status, 401);
      assert.equal((await fetch(`${server.origin}${route}`, { method, headers: { cookie: adminCookie } })).status, 404);
    }

    assert.equal((await fetch(`${server.origin}/api/admin/overview`, { headers: bearer })).status, 401);
    assert.equal((await fetch(`${server.origin}/api/backup`, { headers: bearer })).status, 401);
    assert.equal((await fetch(`${server.origin}/api/settings/harness/auth/redirect`, { headers: bearer })).status, 401);

    const policyWrite = await fetch(`${server.origin}/api/permissions`, {
      method: 'PUT',
      headers: { ...bearer, 'content-type': 'application/json' },
      body: JSON.stringify({
        grants: [{ subjectType: 'bot', subjectKey: 'Security Test', resource: 'Contacts', level: 'read' }],
      }),
    });
    assert.equal(policyWrite.status, 401);

    const googleDisconnect = await fetch(`${server.origin}/api/connections/google/account/disconnect`, {
      method: 'POST',
      headers: { ...bearer, 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(googleDisconnect.status, 401);
  } finally {
    await stopServer(server);
  }
});

test('the backup file is named with the local date, not the UTC date', async () => {
  // Whichever of these is on a different calendar day from UTC right now.
  const timeZone = new Date().getUTCHours() < 11 ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati';
  const server = await startServer({ extraEnv: { TZ: timeZone } });
  try {
    const response = await fetch(`${server.origin}/api/backup`, { headers: { cookie: await loginAsBootAdmin(server) } });
    assert.equal(response.status, 200);
    const today = new Intl.DateTimeFormat('en-CA', { timeZone }).format(new Date());
    assert.match(response.headers.get('content-disposition'), new RegExp(`miaos-backup-${today}\\.json`));
  } finally {
    await stopServer(server);
  }
});

test('interactive controls reject cross-origin browser requests', async () => {
  const server = await startServer({});
  try {
    const adminCookie = await loginAsBootAdmin(server);
    const response = await fetch(`${server.origin}/api/backup`, {
      headers: { cookie: adminCookie, origin: 'https://attacker.example', 'sec-fetch-site': 'cross-site' },
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).error, 'cross_site_request');

    const profileMutation = await fetch(`${server.origin}/api/me`, {
      method: 'PUT',
      headers: {
        cookie: adminCookie,
        origin: 'https://attacker.example',
        'sec-fetch-site': 'cross-site',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ displayName: 'Cross-site mutation' }),
    });
    assert.equal(profileMutation.status, 403);
  } finally {
    await stopServer(server);
  }
});

test('admin disabled updates require a strict boolean', async () => {
  const server = await startServer({ seedRows: [{ email: 'strict-disabled@example.com', password: 'strict-disabled-password', role: 'member' }] });
  try {
    const adminCookie = await loginAsBootAdmin(server);
    const stringFalse = await fetch(`${server.origin}/api/admin/users/strict-disabled@example.com`, {
      method: 'PATCH',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ disabled: 'false' }),
    });
    assert.equal(stringFalse.status, 400);

    const user = await (await fetch(`${server.origin}/api/admin/users`, { headers: { cookie: adminCookie } })).json();
    assert.equal(user.find((row) => row.email === 'strict-disabled@example.com').disabled, false);
  } finally {
    await stopServer(server);
  }
});

test('INSTANCE_PASSWORD is ignored once the users table is populated', async () => {
  const server = await startServer({ extraEnv: { INSTANCE_PASSWORD: 'shared-secret' } });
  try {
    const attempt = await fetch(`${server.origin}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'nobody-yet@example.com', password: 'shared-secret' }),
    });
    assert.equal(attempt.status, 400);
  } finally {
    await stopServer(server);
  }
});

test('single-user release bootstraps only the exact configured owner', async () => {
  const server = await startServer({
    includeBootAdmin: false,
    extraEnv: {
      ADMIN_EMAILS: '',
      INSTANCE_PASSWORD: 'single-owner-bootstrap-password',
      MIAOS_SINGLE_USER_EMAIL: BOOT_ADMIN.email,
    },
  });
  try {
    const rejected = await login(server.origin, 'another@example.com', 'single-owner-bootstrap-password');
    assert.equal(rejected.response.status, 400);

    const owner = await login(server.origin, BOOT_ADMIN.email, 'single-owner-bootstrap-password');
    assert.equal(owner.response.status, 200);
    const database = store.openDb(server.dbPath, '');
    const users = store.listUsers(database);
    database.close();
    assert.equal(users.length, 1);
    assert.equal(users[0].email, BOOT_ADMIN.email);
    assert.equal(users[0].role, 'admin');
    assert.equal(users[0].disabled, 0);
  } finally {
    await stopServer(server);
  }
});

test('team release bootstraps only the configured admin on an empty users table', async () => {
  const server = await startServer({
    includeBootAdmin: false,
    extraEnv: {
      ADMIN_EMAILS: BOOT_ADMIN.email,
      INSTANCE_PASSWORD: 'team-bootstrap-password',
      MIAOS_SINGLE_USER_EMAIL: '',
      MIAOS_RELEASE_PROFILE: 'team-search',
      MIAOS_BIND_HOST: '0.0.0.0',
    },
  });
  try {
    const rejected = await login(server.origin, 'another@example.com', 'team-bootstrap-password');
    assert.equal(rejected.response.status, 400);
    const wrongPassword = await login(server.origin, BOOT_ADMIN.email, 'wrong-team-password');
    assert.equal(wrongPassword.response.status, 401);

    const owner = await login(server.origin, BOOT_ADMIN.email, 'team-bootstrap-password');
    assert.equal(owner.response.status, 200);
    const database = store.openDb(server.dbPath, '');
    const users = store.listUsers(database);
    database.close();
    assert.equal(users.length, 1);
    assert.equal(users[0].email, BOOT_ADMIN.email);
    assert.equal(users[0].role, 'admin');

    // Once the durable owner exists, the shared password cannot mint another
    // named user even though that password remains in the process environment.
    const afterBootstrap = await login(server.origin, 'teammate@example.com', 'team-bootstrap-password');
    assert.equal(afterBootstrap.response.status, 400);
  } finally {
    await stopServer(server);
  }
});

test('deleting a user during an in-flight native dispatch aborts it before bot or agent side effects', async () => {
  const member = { email: 'dispatch-owner@example.com', password: 'dispatch-owner-password', role: 'member' };
  const preloadScript = `
const fs = require('node:fs');
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.startHermesGatewayRuntime = async () => {};
inference.closeHermesGatewayRuntime = async () => {};
inference.runInferenceViaHermesGateway = ({ signal }) => new Promise((resolve, reject) => {
  let settled = false;
  const abort = () => {
    if (settled) return;
    settled = true;
    const error = new Error('test dispatch aborted');
    error.name = 'AbortError';
    error.code = 'ABORT_ERR';
    reject(error);
  };
  fs.writeFileSync(process.env.MIAOS_TEST_GATE_READY, 'ready');
  if (signal && signal.aborted) return abort();
  if (signal) signal.addEventListener('abort', abort, { once: true });
});
`;
  const server = await startServer({ seedRows: [member], preloadScript });
  try {
    const adminCookie = await loginAsBootAdmin(server);
    const memberLogin = await login(server.origin, member.email, member.password);
    assert.equal(memberLogin.response.status, 200);

    const createdConversation = await fetch(`${server.origin}/api/conversations`, {
      method: 'POST',
      headers: { cookie: memberLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'agent', name: 'Mia', metadata: { agentId: 'gateway' } }),
    });
    assert.equal(createdConversation.status, 201);
    const conversation = (await createdConversation.json()).conversation;

    const triggerResponse = await fetch(`${server.origin}/api/conversations/${conversation.id}/events`, {
      method: 'POST',
      headers: { cookie: memberLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        content: { text: 'Please research this request and summarize the result.' },
        clientIdempotencyKey: 'in-flight-user-deletion-race',
      }),
    });
    assert.equal(triggerResponse.status, 201);
    const triggerBody = await triggerResponse.json();
    const dispatch = triggerBody.dispatch.dispatches.find((candidate) => candidate.targetType === 'gateway');
    assert.ok(dispatch);
    await waitForFile(server.dispatchReadyPath, server.child, server.logs);

    const deletion = await fetch(`${server.origin}/api/admin/users/${encodeURIComponent(member.email)}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie },
    });
    assert.equal(deletion.status, 200);

    let dispatchRow = null;
    let eventRows = [];
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const database = new Database(server.dbPath);
      dispatchRow = database.prepare(
        'SELECT status, last_error AS lastError FROM conversation_dispatches WHERE id = ?'
      ).get(dispatch.id);
      eventRows = database.prepare(
        'SELECT type, metadata FROM events WHERE company_id = ? AND conversation_id = ? ORDER BY sequence'
      ).all(conversation.companyId, conversation.id);
      database.close();
      if (dispatchRow && dispatchRow.status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.deepEqual(dispatchRow, { status: 'failed', lastError: 'cancelled by user' });
    const persistedReply = eventRows.some((row) => {
      const metadata = JSON.parse(row.metadata || '{}');
      return row.type === 'agent_message' && metadata.progress !== true;
    });
    assert.equal(persistedReply, false);
    assert.equal(eventRows.some((row) => row.type === 'bot_message'), false);

    const database = store.openDb(server.dbPath, '');
    const createdBot = store.loadAll(database, 'bots').find((bot) => bot.name === 'Delayed Bot');
    const handoff = database.prepare(
      `SELECT 1 FROM events
        WHERE json_extract(metadata, '$.sourceEventId') = ?
           OR (json_extract(metadata, '$.dispatchId') = ?
               AND json_extract(metadata, '$.progress') IS NOT 1)
        LIMIT 1`
    ).get(triggerBody.event.id, dispatch.id);
    database.close();
    assert.equal(createdBot, undefined);
    assert.equal(handoff, undefined);
  } finally {
    await stopServer(server);
  }
});

test('deleting a cron owner after scan drops the stale result before native delivery', async () => {
  const owner = { email: 'cron-owner@example.com', password: 'cron-owner-password', role: 'member' };
  const preloadScript = `
const fs = require('node:fs');
const cronSync = require(${JSON.stringify(path.join(BACKEND_DIR, 'cron-sync.js'))});
cronSync.listUndeliveredBotCronResults = async () => {
  fs.writeFileSync(process.env.MIAOS_TEST_CRON_SCAN_READY, 'ready');
  while (!fs.existsSync(process.env.MIAOS_TEST_CRON_RELEASE)) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return [{
    bot: {
      id: 'cron-race-bot',
      name: 'Cron race bot',
      owner: ${JSON.stringify(owner.email)},
      workspaceId: 'multiplayer_test',
      status: 'running',
    },
    jobId: 'cron-race-job',
    sessionId: 'cron-race-session',
    content: 'stale scheduled result',
    artifacts: [],
  }];
};
`;
  const server = await startServer({ seedRows: [owner], preloadScript, cronRace: true });
  try {
    await waitForFile(server.cronScanReadyPath, server.child, server.logs);
    const adminCookie = await loginAsBootAdmin(server);
    const deletion = await fetch(`${server.origin}/api/admin/users/${encodeURIComponent(owner.email)}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie },
    });
    assert.equal(deletion.status, 200);
    fs.writeFileSync(server.cronReleasePath, 'release');
    await waitForLog(server.logs, server.child, 'bot cron delivery failed cron-race-bot');

    const database = store.openDb(server.dbPath, '');
    const recreatedBot = store.loadOne(database, 'bots', 'cron-race-bot');
    const recreatedConversation = database.prepare(
      `SELECT 1 FROM conversations
        WHERE json_extract(metadata, '$.botId') = ?
        LIMIT 1`
    ).get('cron-race-bot');
    const deliveredEvent = database.prepare(
      `SELECT 1 FROM events
        WHERE type = 'bot_message'
          AND json_extract(metadata, '$.cronJobId') = ?
        LIMIT 1`
    ).get('cron-race-job');
    database.close();
    assert.equal(recreatedBot, null);
    assert.equal(recreatedConversation, undefined);
    assert.equal(deliveredEvent, undefined);
  } finally {
    await stopServer(server);
  }
});

test('deleting a user while a native Google action is blocked prevents provider mutation', async () => {
  const member = { email: 'google-race-owner@example.com', password: 'google-race-owner-password', role: 'member' };
  const sheetId = 'sheet_id_1234567890';
  const preloadScript = `
const fs = require('node:fs');
const path = require('node:path');
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
const googleContext = require(${JSON.stringify(path.join(BACKEND_DIR, 'google-workspace-context.js'))});
const googleConnectorModule = require(${JSON.stringify(path.join(BACKEND_DIR, 'google-account-connector.js'))});
const tempDir = path.dirname(process.env.MIAOS_TEST_GATE_READY);
const releasePath = path.join(tempDir, 'google-action-gate-release');
const providerCalledPath = path.join(tempDir, 'google-provider-called');
const providerFinishedPath = path.join(tempDir, 'google-provider-finished');
function waitForRelease() {
  return new Promise((resolve) => {
    const check = () => {
      if (fs.existsSync(releasePath)) return resolve();
      setTimeout(check, 5);
    };
    check();
  });
}
googleContext.buildGoogleWorkspaceAgentContext = async () => ({
  text: 'Google Workspace connector (authoritative server state): CONNECTED',
});
googleConnectorModule.createGoogleAccountConnector = () => ({
  status: async () => {
    fs.writeFileSync(process.env.MIAOS_TEST_GATE_READY, 'google-status-blocked');
    await waitForRelease();
    return { state: 'connected', connected: true };
  },
  runOperation: async () => {
    fs.writeFileSync(providerCalledPath, 'called');
    fs.writeFileSync(providerFinishedPath, 'finished');
    return { updatedCells: 1 };
  },
  start: async () => ({ state: 'connected', connected: true }),
  testConnection: async () => ({ state: 'connected', connected: true }),
  disconnect: async () => ({ state: 'not_connected', connected: false }),
});
inference.startHermesGatewayRuntime = async () => {};
inference.closeHermesGatewayRuntime = async () => {};
inference.runInferenceViaHermesGateway = async () => ({
  text: 'Spreadsheet update prepared.\\n<MIA_GOOGLE_ACTION>{"type":"sheets.values.update","spreadsheetId":"${sheetId}","range":"Sheet1!A1:B1","values":[["safe"]]}</MIA_GOOGLE_ACTION>',
  storedSessionId: null,
});
`;
  const server = await startServer({
    seedRows: [member],
    preloadScript,
    extraEnv: { MIAOS_GOOGLE_ACCOUNT_OWNER: member.email },
  });
  try {
    const adminCookie = await loginAsBootAdmin(server);
    const memberLogin = await login(server.origin, member.email, member.password);
    assert.equal(memberLogin.response.status, 200);

    const createdConversation = await fetch(`${server.origin}/api/conversations`, {
      method: 'POST',
      headers: { cookie: memberLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'agent', name: 'Mia', metadata: { agentId: 'gateway' } }),
    });
    assert.equal(createdConversation.status, 201);
    const conversation = (await createdConversation.json()).conversation;
    const triggerResponse = await fetch(`${server.origin}/api/conversations/${conversation.id}/events`, {
      method: 'POST',
      headers: { cookie: memberLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        content: { text: `Update this spreadsheet: https://docs.google.com/spreadsheets/d/${sheetId}/edit` },
        clientIdempotencyKey: 'google-action-user-deletion-race',
      }),
    });
    assert.equal(triggerResponse.status, 201);
    const triggerBody = await triggerResponse.json();
    const dispatch = triggerBody.dispatch.dispatches.find((candidate) => candidate.targetType === 'gateway');
    assert.ok(dispatch);
    await waitForFile(server.dispatchReadyPath, server.child, server.logs);

    const deletion = await fetch(`${server.origin}/api/admin/users/${encodeURIComponent(member.email)}`, {
      method: 'DELETE',
      headers: { cookie: adminCookie },
    });
    assert.equal(deletion.status, 200);
    fs.writeFileSync(path.join(server.tempDir, 'google-action-gate-release'), 'release');

    let dispatchRow = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const database = new Database(server.dbPath);
      dispatchRow = database.prepare(
        'SELECT status, last_error AS lastError FROM conversation_dispatches WHERE id = ?'
      ).get(dispatch.id);
      database.close();
      if (dispatchRow && dispatchRow.status === 'failed') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }

    assert.deepEqual(dispatchRow, { status: 'failed', lastError: 'cancelled by user' });
    assert.equal(fs.existsSync(path.join(server.tempDir, 'google-provider-called')), false);
    assert.equal(fs.existsSync(path.join(server.tempDir, 'google-provider-finished')), false);
    const database = store.openDb(server.dbPath, '');
    const eventRows = database.prepare(
      'SELECT type, metadata FROM events WHERE company_id = ? AND conversation_id = ? ORDER BY sequence'
    ).all(conversation.companyId, conversation.id);
    database.close();
    assert.equal(eventRows.some((row) => {
      const metadata = JSON.parse(row.metadata || '{}');
      return row.type === 'agent_message' && metadata.progress !== true;
    }), false);
  } finally {
    await stopServer(server);
  }
});

test('single-user release rejects another provisioned user and legacy sessions become invalid after user migration', async () => {
  const single = await startServer({
    seedRows: [{ email: 'teammate@example.com', password: 'teammate-horse-battery', role: 'member' }],
    includeBootAdmin: false,
    extraEnv: {
      ADMIN_EMAILS: '',
      INSTANCE_PASSWORD: 'single-owner-bootstrap-password',
      MIAOS_SINGLE_USER_EMAIL: BOOT_ADMIN.email,
    },
  });
  try {
    const ownerLogin = await login(single.origin, BOOT_ADMIN.email, 'single-owner-bootstrap-password');
    assert.equal(ownerLogin.response.status, 200);
    assert.equal((await login(single.origin, 'teammate@example.com', 'teammate-horse-battery')).response.status, 400);
    const demote = await fetch(`${single.origin}/api/admin/users/${encodeURIComponent(BOOT_ADMIN.email)}`, {
      method: 'PATCH',
      headers: { cookie: ownerLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ role: 'member' }),
    });
    assert.equal(demote.status, 400);
    const disable = await fetch(`${single.origin}/api/admin/users/${encodeURIComponent(BOOT_ADMIN.email)}`, {
      method: 'PATCH',
      headers: { cookie: ownerLogin.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ disabled: true }),
    });
    assert.equal(disable.status, 400);

    const inviteToken = 'single-user-non-owner-invite-token';
    const database = store.openDb(single.dbPath, '');
    store.createInvite(database, {
      id: crypto.randomUUID(),
      email: 'invitee@example.com',
      tokenHash: crypto.createHash('sha256').update(inviteToken).digest('hex'),
      role: 'member',
      purpose: 'invite',
      invitedBy: BOOT_ADMIN.email,
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    database.close();
    const inviteAcceptance = await fetch(`${single.origin}/api/invite/${inviteToken}/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ password: 'invitee-password-long-enough' }),
    });
    assert.equal(inviteAcceptance.status, 404);
  } finally {
    await stopServer(single);
  }

  const legacy = await startServer({
    includeBootAdmin: false,
    extraEnv: { ADMIN_EMAILS: '', INSTANCE_PASSWORD: 'legacy-shared-password', MIAOS_SINGLE_USER_EMAIL: '' },
  });
  try {
    const oldLogin = await login(legacy.origin, 'legacy@example.com', 'legacy-shared-password');
    assert.equal(oldLogin.response.status, 200);
    const database = store.openDb(legacy.dbPath, '');
    store.createUser(database, {
      email: BOOT_ADMIN.email,
      passwordHash: passwordRecord(BOOT_ADMIN.password),
      role: 'admin',
    });
    database.close();
    const rejected = await fetch(`${legacy.origin}/api/users`, { headers: { cookie: oldLogin.cookie } });
    assert.equal(rejected.status, 401);
  } finally {
    await stopServer(legacy);
  }
});

test('POST /api/login is rate limited: 429 with Retry-After after repeated attempts for one email', async () => {
  const server = await startServer({});
  try {
    let last;
    for (let i = 0; i < 12; i += 1) {
      last = await fetch(`${server.origin}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: 'rate-limited-target@example.com', password: 'wrong-password-here' }),
      });
      if (last.status === 429) break;
    }
    assert.equal(last.status, 429);
    assert.ok(last.headers.get('retry-after'));
  } finally {
    await stopServer(server);
  }
});

test('POST /api/admin/users with no password returns an invite link instead of creating a user', async () => {
  const server = await startServer({});
  try {
    const adminCookie = await loginAsBootAdmin(server);
    const created = await fetch(`${server.origin}/api/admin/users`, {
      method: 'POST',
      headers: { cookie: adminCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'invited@example.com', role: 'member' }),
    });
    assert.equal(created.status, 201);
    const body = await created.json();
    assert.ok(body.invite && body.invite.link.includes('/invite/'));

    const users = await (await fetch(`${server.origin}/api/admin/users`, { headers: { cookie: adminCookie } })).json();
    assert.equal(users.find((u) => u.email === 'invited@example.com'), undefined);
  } finally {
    await stopServer(server);
  }
});


test('API key route distinguishes a successful writer from failed runtime startup (mocked runtime)', async () => {
  const preloadScript = `
const inference = require(${JSON.stringify(path.join(BACKEND_DIR, 'inference.js'))});
inference.withStoppedHermesGateway = async (operation) => ({
  value: await operation(), runtimeReady: false, runtimeError: new Error('fixture runtime unavailable')
});
`;
  const server = await startServer({ preloadScript, extraEnv: { HERMES_BIN: '/usr/bin/true' } });
  try {
    const cookie = await loginAsBootAdmin(server);
    const response = await fetch(`${server.origin}/api/settings/harness/api-key`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'deepseek', apiKey: 'fixture-provider-key' }),
    });
    assert.equal(response.status, 502);
    const body = await response.json();
    assert.equal(body.credentialSaved, true);
    assert.equal(body.runtimeReady, false);
    assert.equal(body.code, 'runtime_unavailable');
    assert.match(body.error, /saved/);
    assert.doesNotMatch(JSON.stringify(body), /fixture-provider-key/);
  } finally { await stopServer(server); }
});
