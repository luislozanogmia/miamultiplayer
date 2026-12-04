import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { HermesGatewayClient, waitForRecordedGatewayExit, bindableGatewayPort, stopStaleHermesServers } = require('./hermes-gateway-client.js');
import { spawn as spawnProcess } from 'node:child_process';

test('a fresh session waits for constructor normalization before pinning and submitting its selected model', async () => {
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9127/api/ws', WebSocketImpl: class {} });
  const calls = [];
  let model = null;
  let releaseBuild;
  const built = new Promise(resolve => { releaseBuild = resolve; });
  client.request = async (method, params) => {
    calls.push(method + (params.key ? ':' + params.key : ''));
    if (method === 'session.create') {
      setImmediate(() => {
        model = 'deepseek-v4-flash';
        const info = { model, provider: 'deepseek' };
        client.sessionInfo.set('live', info);
        client.sessionReadyWaiters.get('live')?.resolve(info);
        releaseBuild();
      });
      return { session_id: 'live', stored_session_id: 'stored', info: { model: 'deepseek-flash', provider: 'deepseek', lazy: true } };
    }
    if (method === 'config.set') {
      assert.notEqual(model, null, 'selection must not run before the agent is built');
      model = params.value.split(' --provider ')[0];
      client.sessionInfo.set('live', { model, provider: 'deepseek' });
      return { value: model, confirm_required: false };
    }
    if (method === 'prompt.submit') {
      assert.equal(model, 'deepseek-flash');
      client.handleTurnEvent(client.turns.get('live'), 'message.complete', { text: 'proposal', status: 'complete' });
      return { status: 'streaming' };
    }
  };
  const result = await client.run({ message: 'Create a greeting bot', options: { model: 'deepseek-flash', provider: 'deepseek' } });
  await built;
  assert.equal(result.text, 'proposal');
  assert.deepEqual(calls, ['session.create', 'config.set:model', 'prompt.submit']);
  client.close();
});

test('an acknowledged selection that leaves the wrong live model never submits a prompt', async () => {
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9127/api/ws', WebSocketImpl: class {} });
  client.sessionInfo.set('live', { model: 'wrong-model', provider: 'deepseek' });
  const calls = [];
  client.request = async (method) => { calls.push(method); return { value: 'deepseek-flash', confirm_required: false }; };
  await assert.rejects(client.applySessionSelection('live', { model: 'deepseek-flash', provider: 'deepseek' }, { lazy: true }), /did not apply/);
  assert.deepEqual(calls, ['config.set']);
  client.close();
});

test('choosing a model confirms the switch, so a large chat is not held back by Hermes', async () => {
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9127/api/ws', WebSocketImpl: class {} });
  client.sessionInfo.set('live', { model: 'grok-4', provider: 'xai' });
  // Hermes writes nothing and asks again unless the request carries the flag.
  client.request = async (method, params) => {
    assert.equal(method, 'config.set');
    if (!params.confirm_expensive_model) return { value: params.value, confirm_required: true, confirm_message: '!!! LARGE CONTEXT MODEL SWITCH !!!' };
    client.sessionInfo.set('live', { model: 'deepseek-flash', provider: 'deepseek' });
    return { value: 'deepseek-flash', confirm_required: false };
  };
  await client.applySessionSelection('live', { model: 'deepseek-flash', provider: 'deepseek' }, { model: 'grok-4', provider: 'xai' });
  assert.equal(client.sessionInfo.get('live').model, 'deepseek-flash');
  client.close();
});

test('Hermes gateway credentials are confined to loopback and cannot be embedded in configuration URLs', () => {
  assert.throws(() => new HermesGatewayClient({
    url: 'wss://gateway.example.com/api/ws', token: 'secret', WebSocketImpl: class {}, env: {},
  }), /loopback host/);
  assert.throws(() => new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws?token=embedded', WebSocketImpl: class {}, env: {},
  }), /must not embed credentials/);
});

test('Hermes gateway client creates, streams, and resumes a persistent session', async () => {
  const calls = [];
  const events = [];
  let nextSession = 0;
  class FakeWebSocket {
    static OPEN = 1;

    constructor(url) {
      this.url = url;
      this.readyState = 0;
      setImmediate(() => {
        this.readyState = 1;
        this.onopen?.();
        this.onmessage?.({ data: `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'event',
          params: { type: 'gateway.ready', payload: {} },
        })}\n` });
      });
    }

    send(raw) {
      const request = JSON.parse(raw.trim());
      calls.push(request);
      const respond = (frame) => setImmediate(() => this.onmessage?.({ data: `${JSON.stringify(frame)}\n` }));
      if (request.method === 'session.create') {
        nextSession += 1;
        respond({ jsonrpc: '2.0', id: request.id, result: {
          session_id: `live-${nextSession}`,
          stored_session_id: `stored-${nextSession}`,
        } });
      } else if (request.method === 'session.resume') {
        respond({ method: 'event', params: { type: 'session.info', session_id: 'live-resumed', payload: { model: 'profile-default', provider: 'default' } } });
        respond({ jsonrpc: '2.0', id: request.id, result: {
          session_id: 'live-resumed',
          session_key: request.params.session_id,
          // A lazy resume reports the profile's global default, which can look
          // like the picker's choice while the stored row still carries the
          // provider it was created with. The client must re-pin regardless.
          info: { model: 'deepseek-chat', provider: 'deepseek', lazy: true },
        } });
      } else if (request.method === 'config.set') {
        if (request.params.key === 'model') respond({ method: 'event', params: { type: 'session.info', session_id: request.params.session_id, payload: { model: request.params.value.split(' --provider ')[0], provider: request.params.value.split(' --provider ')[1] } } });
        respond({ jsonrpc: '2.0', id: request.id, result: { key: request.params.key, value: request.params.value } });
      } else if (request.method === 'session.cwd.set') {
        respond({ jsonrpc: '2.0', id: request.id, result: { cwd: request.params.cwd } });
      } else if (request.method === 'image.attach') {
        respond({ jsonrpc: '2.0', id: request.id, result: {
          attached: true,
          path: request.params.path,
          count: 1,
        } });
      } else if (request.method === 'prompt.submit') {
        const sid = request.params.session_id;
        respond({ jsonrpc: '2.0', method: 'event', params: {
          type: 'tool.complete', session_id: sid, payload: {
            name: 'terminal', args: { command: 'printf safe-trace' }, result_text: 'safe-trace',
          },
        }});
        respond({ jsonrpc: '2.0', method: 'event', params: {
          type: 'message.delta', session_id: sid, payload: { text: 'native ' },
        } });
        respond({ jsonrpc: '2.0', method: 'event', params: {
          type: 'message.complete', session_id: sid, payload: { text: 'native reply', status: 'complete' },
        } });
        respond({ jsonrpc: '2.0', id: request.id, result: { status: 'streaming' } });
      }
    }

    close() {
      this.readyState = 3;
    }
  }

  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws',
    token: 'test-token',
    WebSocketImpl: FakeWebSocket,
    env: {},
    onEvent: (type, payload) => events.push({ type, payload }),
  });

  const turnEvents = [];
  const first = await client.run({
    seedMessages: [{ role: 'system', content: 'Mia' }],
    title: 'Native chat',
    message: 'hello',
    options: {
      provider: 'openai-codex',
      model: 'gpt-5.6-luna',
      fast: true,
      profile: 'miaos-bot',
      artifactWorkspace: '/tmp/miaos-bot-artifacts',
      workspaceDir: '/tmp/miaos-workspace',
    },
    imagePaths: ['/tmp/miaos-image.png'],
    onEvent: (type, payload) => turnEvents.push({ type, payload }),
  });
  assert.deepEqual(first, { text: 'native reply', storedSessionId: 'stored-1' });

  const second = await client.run({
    storedSessionId: first.storedSessionId,
    message: 'again',
    options: {
      provider: 'deepseek',
      model: 'deepseek-chat',
      fast: false,
      reasoningEffort: 'high',
      profile: 'miaos-bot',
      workspaceDir: '/tmp/miaos-workspace',
    },
  });
  assert.deepEqual(second, { text: 'native reply', storedSessionId: 'stored-1' });
  // Both fresh profile-backed sessions and resumed sessions are explicitly
  // pinned before their prompt so a profile default cannot replace the picker.
  assert.deepEqual(calls.filter((call) => call.method === 'config.set').map((call) => call.params), [
    { session_id: 'live-1', key: 'model', value: 'gpt-5.6-luna --provider openai-codex', confirm_expensive_model: true },
    { session_id: 'live-1', key: 'fast', value: 'fast' },
    { session_id: 'live-resumed', key: 'model', value: 'deepseek-chat --provider deepseek', confirm_expensive_model: true },
    { session_id: 'live-resumed', key: 'fast', value: 'normal' },
    { session_id: 'live-resumed', key: 'reasoning', value: 'high' },
  ]);
  const resumeIndex = calls.findIndex((call) => call.method === 'session.resume');
  const modelSetIndex = calls.findIndex((call) => call.method === 'config.set'
    && call.params.session_id === 'live-resumed' && call.params.key === 'model');
  const secondSubmitIndex = calls.map((call) => call.method).lastIndexOf('prompt.submit');
  assert.ok(resumeIndex < modelSetIndex && modelSetIndex < secondSubmitIndex);
  assert.equal(calls.filter((call) => call.method === 'session.create').length, 1);
  assert.equal(calls.filter((call) => call.method === 'session.resume').length, 1);
  assert.equal(calls.filter((call) => call.method === 'session.cwd.set').length, 1);
  assert.equal(calls.filter((call) => call.method === 'image.attach').length, 1);
  assert.equal(calls.filter((call) => call.method === 'prompt.submit').length, 2);
  assert.equal(calls.find((call) => call.method === 'session.create').params.profile, 'miaos-bot');
  assert.equal('artifact_workspace' in calls.find((call) => call.method === 'session.create').params, false);
  assert.equal(calls.find((call) => call.method === 'session.resume').params.profile, 'miaos-bot');
  assert.deepEqual(calls.find((call) => call.method === 'session.cwd.set').params, {
    session_id: 'live-resumed',
    cwd: '/tmp/miaos-workspace',
  });
  assert.equal(calls[0].params.messages[0].role, 'system');
  assert.deepEqual(calls.find((call) => call.method === 'image.attach').params, {
    session_id: 'live-1',
    path: '/tmp/miaos-image.png',
  });
  assert.ok(
    calls.findIndex((call) => call.method === 'image.attach')
      < calls.findIndex((call) => call.method === 'prompt.submit')
  );
  assert.equal(calls.at(-1).params.text, 'again');
  assert.equal(events.filter((event) => event.type === 'tool.complete').length, 2);
  assert.equal(events.find((event) => event.type === 'tool.complete').payload.args.command, 'printf safe-trace');
  assert.equal(turnEvents.filter((event) => event.type === 'tool.complete').length, 1);
  assert.equal(turnEvents[0].payload.args.command, 'printf safe-trace');
  assert.match(client.endpoint(), /token=test-token/);
  client.close();
});

test('an unchanged picker selection resumes without re-pinning, and a lazy-resume fast rejection recreates the session with fast pinned at create', async () => {
  const calls = [];
  let nextSession = 0;
  class FakeWebSocket {
    static OPEN = 1;

    constructor() {
      this.readyState = 0;
      setImmediate(() => {
        this.readyState = 1;
        this.onopen?.();
        this.onmessage?.({ data: `${JSON.stringify({
          jsonrpc: '2.0', method: 'event', params: { type: 'gateway.ready', payload: {} },
        })}\n` });
      });
    }

    send(raw) {
      const request = JSON.parse(raw.trim());
      calls.push(request);
      const respond = (frame) => setImmediate(() => this.onmessage?.({ data: `${JSON.stringify(frame)}\n` }));
      if (request.method === 'session.create') {
        nextSession += 1;
        respond({ jsonrpc: '2.0', id: request.id, result: {
          session_id: `live-${nextSession}`, stored_session_id: `stored-${nextSession}`,
        } });
      } else if (request.method === 'session.resume') {
        respond({ method: 'event', params: { type: 'session.info', session_id: 'live-resumed', payload: { model: 'profile-default', provider: 'default' } } });
        respond({ jsonrpc: '2.0', id: request.id, result: {
          session_id: 'live-resumed',
          session_key: request.params.session_id,
          info: { model: 'anthropic/claude-opus-4.6', lazy: true },
        } });
      } else if (request.method === 'config.set') {
        if (request.params.key === 'model') respond({ method: 'event', params: { type: 'session.info', session_id: request.params.session_id, payload: { model: request.params.value.split(' --provider ')[0], provider: request.params.value.split(' --provider ')[1] } } });
        if (request.params.session_id === 'live-resumed'
          && request.params.key === 'fast' && request.params.value === 'fast') {
          // The pinned gateway validates fast mode against the profile default
          // model on a lazy resume, not the session's pinned one.
          respond({ jsonrpc: '2.0', id: request.id, error: { code: 4002, message: 'fast mode is not available for this model' } });
        } else {
          respond({ jsonrpc: '2.0', id: request.id, result: { key: request.params.key, value: request.params.value } });
        }
      } else if (request.method === 'prompt.submit') {
        const sid = request.params.session_id;
        respond({ jsonrpc: '2.0', method: 'event', params: {
          type: 'message.complete', session_id: sid, payload: { text: 'ok', status: 'complete' },
        } });
        respond({ jsonrpc: '2.0', id: request.id, result: { status: 'streaming' } });
      }
    }

    close() { this.readyState = 3; }
  }

  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws', token: 'test-token', WebSocketImpl: FakeWebSocket, env: {},
  });
  const selection = { provider: 'xai-oauth', model: 'grok-4.6', fast: true, profile: 'miaos-agent-runtime' };
  const first = await client.run({
    seedMessages: [{ role: 'system', content: 'Mia' }], title: 'Grok chat', message: 'hi', options: selection,
  });
  assert.equal(first.storedSessionId, 'stored-1');
  assert.equal(calls.find((call) => call.method === 'session.create').params.fast, true);

  // Same selection again: the stored row already carries these pins, so the
  // resume must not re-enter config.set (whose fast path is the broken one).
  const second = await client.run({ storedSessionId: 'stored-1', message: 'again', options: selection });
  assert.equal(second.storedSessionId, 'stored-1');
  assert.equal(calls.filter((call) => call.method === 'config.set').length, 2);
  assert.equal(calls.filter((call) => call.method === 'session.resume').length, 1);

  // A cold client (restart) has no cache: the re-pin runs, the gateway rejects
  // fast, and the turn must fall back to a fresh session with fast at create —
  // never fail the user's message.
  client.appliedSelections.clear();
  const seeded = [{ role: 'system', content: 'Mia' }, { role: 'user', content: 'hi' }];
  const third = await client.run({
    storedSessionId: 'stored-1', seedMessages: seeded, message: 'faster now', options: selection,
  });
  assert.equal(third.text, 'ok');
  assert.equal(third.storedSessionId, 'stored-2');
  const creates = calls.filter((call) => call.method === 'session.create');
  assert.equal(creates.length, 2);
  assert.equal(creates[1].params.fast, true);
  assert.equal(creates[1].params.model, 'grok-4.6');
  assert.deepEqual(creates[1].params.messages, seeded);
  client.close();
});

test('Hermes gateway client preserves artifact descriptors, including artifact-only turns', async () => {
  const calls = [];
  class ArtifactWebSocket {
    static OPEN = 1;

    constructor() {
      this.readyState = 0;
      setImmediate(() => {
        this.readyState = 1;
        this.onopen?.();
        this.onmessage?.({ data: `${JSON.stringify({
          jsonrpc: '2.0', method: 'event', params: { type: 'gateway.ready', payload: {} },
        })}\n` });
      });
    }

    send(raw) {
      const request = JSON.parse(raw.trim());
      calls.push(request);
      const respond = frame => setImmediate(() => this.onmessage?.({ data: `${JSON.stringify(frame)}\n` }));
      if (request.method === 'session.create') {
        respond({ jsonrpc: '2.0', id: request.id, result: {
          session_id: 'live-artifact', stored_session_id: 'stored-artifact',
        } });
      } else if (request.method === 'prompt.submit') {
        respond({ jsonrpc: '2.0', method: 'event', params: {
          type: 'message.complete', session_id: 'live-artifact', payload: {
            text: '', status: 'complete', artifacts: [{ filename: 'report.pdf' }],
          },
        } });
        respond({ jsonrpc: '2.0', id: request.id, result: { status: 'streaming' } });
      }
    }

    close() { this.readyState = 3; }
  }

  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws',
    token: 'test-token',
    WebSocketImpl: ArtifactWebSocket,
    env: {},
  });
  const result = await client.run({
    message: 'build the report',
    options: { artifactWorkspace: '/tmp/miaos-bot-artifacts' },
  });
  assert.equal(result.text, '');
  assert.deepEqual(result.artifacts, [{ filename: 'report.pdf' }]);
  assert.equal('artifact_workspace' in calls.find(call => call.method === 'session.create').params, false);
  client.close();
});

test('an aborted Mia turn interrupts the matching live Hermes gateway session', async () => {
  const calls = [];
  class FakeWebSocket {
    constructor() {
      this.readyState = 0;
      setImmediate(() => {
        this.readyState = 1;
        this.onopen?.();
        this.onmessage?.({ data: `${JSON.stringify({
          jsonrpc: '2.0', method: 'event', params: { type: 'gateway.ready', payload: {} },
        })}\n` });
      });
    }

    send(raw) {
      const request = JSON.parse(raw.trim());
      calls.push(request);
      const respond = (result) => setImmediate(() => this.onmessage?.({ data: `${JSON.stringify({
        jsonrpc: '2.0', id: request.id, result,
      })}\n` }));
      if (request.method === 'session.create') {
        respond({ session_id: 'live-stop', stored_session_id: 'stored-stop' });
      } else if (request.method === 'prompt.submit') {
        respond({ status: 'streaming' });
      } else if (request.method === 'session.interrupt') {
        respond({ status: 'interrupted' });
      } else if (request.method === 'session.steer') {
        respond({ status: 'queued', text: request.params.text });
      }
    }

    close() { this.readyState = 3; }
  }

  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws',
    token: 'test-token',
    WebSocketImpl: FakeWebSocket,
    env: {},
  });
  const controller = new AbortController();
  const running = client.run({ message: 'keep browsing', signal: controller.signal });
  while (!calls.some((call) => call.method === 'prompt.submit')) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  controller.abort();

  await assert.rejects(running, (error) => error.name === 'AbortError');
  while (!calls.some((call) => call.method === 'session.interrupt')) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  const interrupt = calls.find((call) => call.method === 'session.interrupt');
  assert.deepEqual(interrupt.params, { session_id: 'live-stop' });
  assert.deepEqual(await client.steer('live-stop', 'take the next link'), {
    status: 'queued', text: 'take the next link',
  });
  assert.deepEqual(calls.find((call) => call.method === 'session.steer').params, {
    session_id: 'live-stop', text: 'take the next link',
  });
  client.close();
});

test('bootstraps one local gateway and terminates the process it owns on close', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-bootstrap-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const spawns = [];
  const lifecycle = [];
  let unrefCalls = 0;
  let killCalls = 0;
  let killSignal = null;
  const child = {
    exitCode: null,
    signalCode: null,
    unref: () => { unrefCalls += 1; },
    once: () => {},
    kill: (signal) => { killCalls += 1; killSignal = signal; },
  };
  const client = new HermesGatewayClient({
    binary: process.execPath,
    WebSocketImpl: class FakeWebSocket {},
    env: {},
    tokenFile: path.join(directory, 'gateway.token'),
    probePortImpl: async () => false,
    stopExternalGatewayImpl: async () => { lifecycle.push('external-stopped'); },
    beforeSpawn: () => { lifecycle.push('stale-credentials-removed'); },
    spawnImpl: (binary, args, options) => {
      lifecycle.push('desktop-started');
      spawns.push({ binary, args, options });
      return child;
    },
  });

  await client.ensureGateway();
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].options.detached, false);
  assert.equal(spawns[0].options.stdio, 'ignore');
  assert.equal(spawns[0].options.env.HERMES_DESKTOP, '1');
  // Stale profile credentials are cleared only once no Hermes is running.
  assert.deepEqual(lifecycle, ['external-stopped', 'stale-credentials-removed', 'desktop-started']);
  assert.equal(unrefCalls, 0);
  assert.equal(client.child, child);

  client.close();
  assert.equal(killCalls, 1);
  assert.equal(killSignal, 'SIGTERM');
  assert.equal(client.child, null);
});

test('an argv launch vector spawns the interpreter with its prefix arguments', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-launch-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const spawns = [];
  const stops = [];
  const client = new HermesGatewayClient({
    launch: { command: process.execPath, prefixArgs: ['C:/mia/hermes-cli.py'] },
    WebSocketImpl: class FakeWebSocket {},
    env: {},
    tokenFile: path.join(directory, 'gateway.token'),
    probePortImpl: async () => false,
    stopExternalGatewayImpl: async (launch) => { stops.push(launch); },
    spawnImpl: (binary, args, options) => {
      spawns.push({ binary, args, options });
      return { unref: () => {}, once: () => {}, kill: () => {} };
    },
  });

  await client.ensureGateway();
  assert.equal(spawns.length, 1);
  assert.equal(spawns[0].binary, process.execPath);
  assert.deepEqual(spawns[0].args.slice(0, 2), ['C:/mia/hermes-cli.py', 'serve']);
  assert.deepEqual(stops, [{ command: process.execPath, prefixArgs: ['C:/mia/hermes-cli.py'] }]);
  client.close();
});

test('connected-app credentials reach Hermes through stdin and stay out of its launch environment', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-secret-pipe-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let spawnRecord;
  let payload = '';
  const stdin = { on() {}, end(value) { payload = value; } };
  const client = new HermesGatewayClient({
    binary: process.execPath,
    WebSocketImpl: class FakeWebSocket {},
    env: {},
    secretEnv: {
      MIA_GOOGLE_BROKER_URL: 'http://127.0.0.1:54321',
      MIA_GOOGLE_BROKER_RUN_TOKEN: 'r'.repeat(43),
    },
    tokenFile: path.join(directory, 'gateway.token'),
    probePortImpl: async () => false,
    stopExternalGatewayImpl: async () => {},
    spawnImpl: (binary, args, options) => {
      spawnRecord = { binary, args, options };
      return { stdin, once() {}, kill() {} };
    },
  });
  await client.ensureGateway();
  assert.equal(spawnRecord.options.stdio[0], 'pipe');
  assert.equal(spawnRecord.options.env.MIAOS_PROCESS_SECRETS_STDIN, '1');
  assert.equal(spawnRecord.options.env.MIA_GOOGLE_BROKER_RUN_TOKEN, undefined);
  assert.equal(spawnRecord.options.env.MIA_GOOGLE_BROKER_URL, undefined);
  assert.deepEqual(JSON.parse(payload), {
    MIA_GOOGLE_BROKER_URL: 'http://127.0.0.1:54321',
    MIA_GOOGLE_BROKER_RUN_TOKEN: 'r'.repeat(43),
  });
  client.close();
});

test('reuses an already-running local gateway instead of spawning a second one', async () => {
  let spawnCalls = 0;
  let cleanupCalls = 0;
  const client = new HermesGatewayClient({
    WebSocketImpl: class FakeWebSocket {},
    env: {},
    token: 'existing-token',
    tokenFile: '',
    probePortImpl: async () => true,
    // A live gateway keeps its cached credential pool and could write it back,
    // so stores are never cleaned underneath it.
    beforeSpawn: () => { cleanupCalls += 1; },
    spawnImpl: () => { spawnCalls += 1; throw new Error('must not spawn'); },
  });

  await client.ensureGateway();
  assert.equal(spawnCalls, 0);
  assert.equal(cleanupCalls, 0);
  assert.match(client.endpoint(), /token=existing-token/);
});

test('does not guess credentials for an already-running gateway', async () => {
  const client = new HermesGatewayClient({
    WebSocketImpl: class FakeWebSocket {},
    env: {},
    tokenFile: '',
    probePortImpl: async () => true,
    spawnImpl: () => { throw new Error('must not spawn'); },
  });

  await assert.rejects(
    client.ensureGateway(),
    /already listening.*MIAOS_HERMES_GATEWAY_TOKEN/
  );
});

test('persists the bootstrap token so a later Mia process can reconnect', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const tokenFile = path.join(directory, 'gateway.token');
  const first = new HermesGatewayClient({
    binary: process.execPath,
    WebSocketImpl: class FakeWebSocket {},
    env: {},
    tokenFile,
    probePortImpl: async () => false,
    stopExternalGatewayImpl: async () => {},
    spawnImpl: () => ({ unref: () => {}, once: () => {} }),
  });

  await first.ensureGateway();
  const token = fs.readFileSync(tokenFile, 'utf8').trim();
  assert.match(token, /^[a-f0-9]{64}$/);

  const second = new HermesGatewayClient({
    binary: process.execPath,
    WebSocketImpl: class FakeWebSocket {},
    env: {},
    tokenFile,
    probePortImpl: async () => true,
    spawnImpl: () => { throw new Error('must not spawn'); },
  });
  await second.ensureGateway();
  assert.match(second.endpoint(), new RegExp(`token=${token}`));
});

test('reads the live authenticated model inventory through the gateway API', async () => {
  const requests = [];
  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws',
    token: 'inventory-token',
    WebSocketImpl: class FakeWebSocket {},
    fetchImpl: async (url, options) => {
      requests.push({ url, options });
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ providers: [{
          slug: 'openai-codex',
          authenticated: true,
          models: ['gpt-5.6-luna'],
        }] }),
      };
    },
  });

  const result = await client.modelOptions({ profile: 'miaos-agent-runtime' });
  assert.equal(result.providers[0].models[0], 'gpt-5.6-luna');
  assert.match(requests[0].url, /^http:\/\/127\.0\.0\.1:9121\/api\/model\/options\?/);
  assert.match(requests[0].url, /include_unconfigured=false/);
  assert.equal(new URL(requests[0].url).searchParams.get('profile'), 'miaos-agent-runtime');
  assert.equal(requests[0].options.headers.Authorization, 'Bearer inventory-token');
});

test('retries the packaged-launch model inventory readiness race', async () => {
  let attempts = 0;
  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws',
    token: 'inventory-token',
    WebSocketImpl: class FakeWebSocket {},
    fetchImpl: async () => {
      attempts += 1;
      if (attempts < 3) throw new TypeError('fetch failed');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ providers: [{
          slug: 'openai-codex',
          authenticated: true,
          models: ['gpt-5.6-luna'],
        }] }),
      };
    },
  });
  client.ensureGateway = async () => true;

  const result = await client.modelOptions({ refresh: true });
  assert.equal(attempts, 3);
  assert.equal(result.providers[0].models[0], 'gpt-5.6-luna');
});

test('closeLiveSessions and deleteStoredSessions drop the gateway state a disconnect or clean slate must not keep', async () => {
  const calls = [];
  class FakeWebSocket {
    constructor() {
      this.readyState = 0;
      setImmediate(() => {
        this.readyState = 1;
        this.onopen?.();
        this.onmessage?.({ data: `${JSON.stringify({ jsonrpc: '2.0', method: 'event', params: { type: 'gateway.ready', payload: {} } })}\n` });
      });
    }
    send(raw) {
      const request = JSON.parse(raw.trim());
      calls.push(request);
      const respond = (frame) => setImmediate(() => this.onmessage?.({ data: `${JSON.stringify(frame)}\n` }));
      if (request.method === 'session.create') {
        respond({ jsonrpc: '2.0', id: request.id, result: { session_id: 'live-a', stored_session_id: 'stored-a' } });
      } else if (request.method === 'session.close') {
        respond({ jsonrpc: '2.0', id: request.id, result: { closed: true } });
      } else if (request.method === 'session.delete') {
        if (request.params.session_id === 'stored-missing') {
          respond({ jsonrpc: '2.0', id: request.id, error: { code: 4007, message: 'session not found' } });
        } else {
          respond({ jsonrpc: '2.0', id: request.id, result: { deleted: request.params.session_id } });
        }
      }
    }
    close() { this.readyState = 3; }
  }
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', token: 'test-token', WebSocketImpl: FakeWebSocket, env: {} });
  const session = await client.createOrResumeSession({ storedSessionId: null, seedMessages: [], title: 't', options: {} });
  assert.equal(session.sessionId, 'live-a');
  assert.equal(await client.closeLiveSessions(), 1);
  assert.equal(await client.closeLiveSessions(), 0);
  assert.deepEqual(calls.filter((call) => call.method === 'session.close').map((call) => call.params), [{ session_id: 'live-a' }]);
  assert.equal(await client.deleteStoredSessions(['stored-a', 'stored-missing', 'stored-a', ''], { profile: 'miaos-agent-runtime' }), 1);
  assert.deepEqual(calls.filter((call) => call.method === 'session.delete').map((call) => call.params), [
    { session_id: 'stored-a', profile: 'miaos-agent-runtime' },
    { session_id: 'stored-missing', profile: 'miaos-agent-runtime' },
  ]);
  client.close();
});

test('stopOwnedGateway terminates the gateway this client started and waits for it to exit', async () => {
  const { EventEmitter } = await import('node:events');
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null, killed: [] });
  child.kill = (signal) => { child.killed.push(signal); setImmediate(() => { child.exitCode = 0; child.emit('exit', 0, null); }); };
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', token: 'test-token', WebSocketImpl: class {}, env: {} });
  assert.equal(await client.stopOwnedGateway(), false, 'nothing owned yet');
  client.child = child;
  client.sessions.add('live-x');
  assert.equal(await client.stopOwnedGateway(), true);
  assert.deepEqual(child.killed, ['SIGTERM']);
  assert.equal(client.child, null);
  assert.equal(client.sessions.size, 0);
  client.close();
});

for (const stage of ['external stop', 'previous exit', 'credential cleanup']) {
  test(`stopping during ${stage} prevents a late gateway spawn`, async () => {
    let release;
    let entered;
    const paused = new Promise(resolve => { entered = resolve; });
    const gate = new Promise(resolve => { release = resolve; });
    const pause = async () => { entered(); await gate; };
    let spawns = 0;
    const client = new HermesGatewayClient({
      binary: '/fixture/hermes', token: 'fixture-token', WebSocketImpl: class {}, env: {},
      probePortImpl: async () => false,
      stopExternalGatewayImpl: stage === 'external stop' ? pause : async () => {},
      waitForGatewayExitImpl: stage === 'previous exit' ? async () => { await pause(); return true; } : async () => true,
      beforeSpawn: stage === 'credential cleanup' ? pause : async () => {},
      spawnImpl: () => { spawns++; return null; },
    });
    const starting = client.ensureGateway();
    await paused;
    const rejected = assert.rejects(starting, /closed|stopp/i);
    const stopping = client.stopOwnedGateway();
    release();
    await stopping;
    await rejected;
    assert.equal(spawns, 0, 'a stopped client must never launch an untracked gateway');
    await assert.rejects(client.ensureGateway(), /closed|stopp/i);
  });
}

// A scriptable gateway for slash-command tests: `handlers[method]` answers a
// request; `socket.push(type, payload)` sends an unsolicited session event.
function scriptedGateway(handlers) {
  const calls = [];
  const sockets = [];
  class ScriptedWebSocket {
    static OPEN = 1;

    constructor() {
      this.readyState = 0;
      sockets.push(this);
      setImmediate(() => {
        this.readyState = 1;
        this.onopen?.();
        this.frame({ jsonrpc: '2.0', method: 'event', params: { type: 'gateway.ready', payload: {} } });
      });
    }

    frame(value) { setImmediate(() => this.onmessage?.({ data: `${JSON.stringify(value)}\n` })); }

    push(type, payload = {}, sessionId = 'live-goal') {
      this.frame({ jsonrpc: '2.0', method: 'event', params: { type, session_id: sessionId, payload } });
    }

    send(raw) {
      const request = JSON.parse(raw.trim());
      calls.push(request);
      const handler = handlers[request.method];
      const reply = handler ? handler(request, this) : {};
      if (reply && reply.error) this.frame({ jsonrpc: '2.0', id: request.id, error: reply.error });
      else this.frame({ jsonrpc: '2.0', id: request.id, result: reply });
    }

    close() { this.readyState = 3; }
  }
  return { calls, sockets, WebSocketImpl: ScriptedWebSocket };
}

const createGoalSession = () => ({ session_id: 'live-goal', stored_session_id: 'stored-goal' });

test('a message sent mid-goal skips the busy cwd rebind and still reaches prompt.submit', async () => {
  let submits = 0;
  const gateway = scriptedGateway({
    'session.create': createGoalSession,
    'session.resume': () => ({ session_id: 'live-goal', session_key: 'stored-goal' }),
    // Hermes refuses cwd.set while a turn runs.
    'session.cwd.set': () => ({ error: { code: 4009, message: 'session busy' } }),
    'prompt.submit': (request, socket) => {
      submits += 1;
      if (submits === 1) {
        socket.push('message.complete', { text: 'First step done.', status: 'complete' });
        return { status: 'streaming' };
      }
      socket.push('message.delta', { text: '4' });
      socket.push('message.complete', { status: 'complete' });
      return { status: 'redirected' };
    },
  });
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', token: 't', WebSocketImpl: gateway.WebSocketImpl, env: {} });
  const options = { workspaceDir: '/tmp/mia-workspace' };
  const first = await client.run({ message: 'go', options });
  // Hermes starts a goal turn, so Mia knows the session is busy.
  gateway.sockets[0].push('message.start');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const second = await client.run({ storedSessionId: first.storedSessionId, message: 'how much is 2+2?', options });
  assert.equal(second.text, '4');
  assert.equal(gateway.calls.filter((call) => call.method === 'session.cwd.set').length, 0, 'no rebind while busy');

  // Busy by Hermes' own account but not yet by Mia's: the 4009 is skipped too.
  gateway.sockets[0].push('message.complete', { status: 'complete' });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const third = await client.run({ storedSessionId: first.storedSessionId, message: 'and 3+3?', options });
  assert.equal(third.text, '4');
  assert.equal(gateway.calls.filter((call) => call.method === 'session.cwd.set').length, 1);
  client.close();
});

test('a slash command goes through command.dispatch, never prompt.submit', async () => {
  const gateway = scriptedGateway({
    'session.create': createGoalSession,
    'command.dispatch': () => ({ type: 'exec', output: '⊙ Goal (active, 2/20 turns): ship it' }),
  });
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', token: 't', WebSocketImpl: gateway.WebSocketImpl, env: {} });
  const result = await client.runCommand({ name: 'goal', arg: 'status', options: {} });
  assert.equal(result.text, '⊙ Goal (active, 2/20 turns): ship it');
  assert.equal(result.sessionId, 'live-goal');
  assert.deepEqual(gateway.calls.find((call) => call.method === 'command.dispatch').params, { session_id: 'live-goal', name: 'goal', arg: 'status' });
  assert.equal(gateway.calls.some((call) => call.method === 'prompt.submit'), false);
  client.close();
});

test('setting a goal shows the notice, then runs the kickoff turn Hermes asks for', async () => {
  const notices = [];
  const gateway = scriptedGateway({
    'session.create': createGoalSession,
    'command.dispatch': () => ({ type: 'send', notice: '⊙ Goal set (20-turn budget): fix the tests', message: 'fix the tests' }),
    'prompt.submit': (request, socket) => {
      socket.push('message.complete', { text: 'Found the failing test.', status: 'complete' });
      return { status: 'streaming' };
    },
  });
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', token: 't', WebSocketImpl: gateway.WebSocketImpl, env: {} });
  const result = await client.runCommand({
    name: 'goal', arg: 'fix the tests', options: {},
    onNotice: (notice) => { notices.push(notice); },
  });
  assert.deepEqual(notices, ['⊙ Goal set (20-turn budget): fix the tests']);
  assert.equal(result.text, 'Found the failing test.');
  assert.equal(gateway.calls.find((call) => call.method === 'prompt.submit').params.text, 'fix the tests');
  client.close();
});

test('a refused command is the answer, not a crash', async () => {
  const gateway = scriptedGateway({
    'session.create': createGoalSession,
    'command.dispatch': () => ({ error: { code: 4009, message: 'session busy — try /compress after the turn' } }),
  });
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', token: 't', WebSocketImpl: gateway.WebSocketImpl, env: {} });
  const result = await client.runCommand({ name: 'compact', options: {} });
  assert.equal(result.text, 'session busy — try /compress after the turn');
  assert.equal(result.commandError, true);
  client.close();
});

test('turns and goal verdicts Hermes starts on its own reach the session listener', async () => {
  const seen = [];
  const gateway = scriptedGateway({
    'session.create': createGoalSession,
    'prompt.submit': (request, socket) => {
      socket.push('message.complete', { text: 'First step done.', status: 'complete' });
      // After the turn, Hermes judges the goal and chains a continuation.
      socket.push('status.update', { kind: 'goal', text: '↻ Continuing toward goal (1/20): tests still fail' });
      socket.push('message.start');
      socket.push('message.delta', { text: 'Second ' });
      socket.push('message.delta', { text: 'step done.' });
      socket.push('message.complete', { status: 'complete' });
      socket.push('status.update', { kind: 'goal', text: '✓ Goal achieved: all tests pass' });
      socket.push('message.complete', { text: 'other session', status: 'complete' }, 'someone-else');
      return { status: 'streaming' };
    },
  });
  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws', token: 't', WebSocketImpl: gateway.WebSocketImpl, env: {},
    onSessionEvent: (sessionId, kind, data) => seen.push({ sessionId, kind, data }),
  });
  const result = await client.run({ message: 'go', options: {} });
  assert.equal(result.text, 'First step done.');
  await new Promise((resolve) => setTimeout(resolve, 30));
  const mine = seen.filter((event) => event.sessionId === 'live-goal');
  assert.deepEqual(mine.map((event) => event.kind), ['goal.status', 'turn.start', 'turn.complete', 'goal.status']);
  assert.equal(mine[2].data.text, 'Second step done.');
  assert.equal(mine[3].data.text, '✓ Goal achieved: all tests pass');
  assert.equal(seen.some((event) => event.sessionId === 'someone-else' && event.data.text === 'other session'), true);
  client.close();
});

test('a background worker still reports to the session listener after the turn that started it', async () => {
  const seen = [];
  const gateway = scriptedGateway({
    'session.create': createGoalSession,
    'prompt.submit': (request, socket) => {
      socket.push('message.complete', { text: 'Two workers are on it.', status: 'complete' });
      socket.push('subagent.tool', { subagent_id: 'w1', goal: 'Price check: compare', tool_name: 'web_search' });
      socket.push('subagent.complete', { subagent_id: 'w1', goal: 'Price check: compare', status: 'completed' });
      return { status: 'streaming' };
    },
  });
  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws', token: 't', WebSocketImpl: gateway.WebSocketImpl, env: {},
    onSessionEvent: (sessionId, kind, data) => seen.push({ sessionId, kind, data }),
  });
  await client.run({ message: 'go', options: {} });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const workers = seen.filter((event) => event.kind === 'worker');
  assert.deepEqual(workers.map((event) => event.data.type), ['subagent.tool', 'subagent.complete']);
  assert.equal(workers[0].data.payload.subagent_id, 'w1');
  client.close();
});

test('a refused first connect attempt leaves one socket, so a reply is not also posted as a goal turn', async () => {
  // Hermes is still starting when Mia first connects, and it sends a
  // session's events to every socket attached to it.
  const sockets = [];
  class StartingGateway {
    constructor() {
      this.readyState = 0;
      const attempt = sockets.push(this);
      setImmediate(() => {
        if (attempt === 1) { this.readyState = 3; this.onerror?.(new Error('connection refused')); return; }
        this.readyState = 1;
        this.onopen?.();
        this.frame({ jsonrpc: '2.0', method: 'event', params: { type: 'gateway.ready', payload: {} } });
      });
    }
    frame(value) { setImmediate(() => this.onmessage?.({ data: `${JSON.stringify(value)}\n` })); }
    send(raw) {
      const request = JSON.parse(raw.trim());
      if (request.method === 'session.create') {
        this.frame({ jsonrpc: '2.0', id: request.id, result: { session_id: 'live-1', stored_session_id: 'stored-1' } });
        return;
      }
      this.frame({ jsonrpc: '2.0', id: request.id, result: { status: 'streaming' } });
      if (request.method !== 'prompt.submit') return;
      for (const socket of sockets.filter((item) => item.readyState === 1)) {
        for (const [type, payload] of [['message.start', {}], ['message.delta', { text: 'awake' }], ['message.complete', { text: 'awake', status: 'complete' }]]) {
          socket.frame({ jsonrpc: '2.0', method: 'event', params: { type, session_id: 'live-1', payload } });
        }
      }
    }
    close() { this.readyState = 3; }
  }
  const seen = [];
  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws', token: 't', WebSocketImpl: StartingGateway, env: {},
    onSessionEvent: (sessionId, kind) => seen.push(kind),
  });
  await client.connect();
  const result = await client.run({ message: 'Reply with just the word awake.', options: {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  client.close();
  assert.equal(result.text, 'awake');
  assert.equal(sockets.length, 2, 'the request after the retry reuses the socket that connected');
  assert.deepEqual(seen, [], 'the reply is not posted a second time as a goal continuation');
});

test('a loop wakeup Hermes starts, and the loop ending, reach the session listener', async () => {
  const seen = [];
  const gateway = scriptedGateway({
    'session.create': createGoalSession,
    'command.dispatch': (request, socket) => {
      // The session's poller fires the first wakeup once the session is idle.
      setTimeout(() => {
        socket.push('status.update', { kind: 'loop', text: '↻ /loop wakeup #1 firing…' });
        socket.push('message.start');
        socket.push('message.delta', { text: 'Build is green.' });
        socket.push('message.complete', { status: 'complete' });
        socket.push('status.update', { kind: 'loop', text: '✓ Loop finished — ran 1/1 times.' });
      }, 5);
      return { type: 'exec', output: '↻ Loop set (every 5m): check the build' };
    },
  });
  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws', token: 't', WebSocketImpl: gateway.WebSocketImpl, env: {},
    onSessionEvent: (sessionId, kind, data) => seen.push({ kind, data }),
  });
  const result = await client.runCommand({ name: 'loop', arg: '5m check the build --times 1', options: {} });
  assert.equal(result.text, '↻ Loop set (every 5m): check the build');
  await new Promise((resolve) => setTimeout(resolve, 40));
  client.close();
  assert.deepEqual(seen.map((event) => event.kind), ['loop.status', 'turn.start', 'turn.complete', 'loop.status']);
  assert.equal(seen[2].data.text, 'Build is green.');
  assert.equal(seen[3].data.text, '✓ Loop finished — ran 1/1 times.');
});

test('reads the goal snapshot for the chip', async () => {
  const gateway = scriptedGateway({
    'session.control.read': () => ({ control: { goal: { title: 'ship it', status: 'active', turns_used: 3, max_turns: 20 } } }),
  });
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', token: 't', WebSocketImpl: gateway.WebSocketImpl, env: {} });
  const control = await client.readSessionControl('live-goal');
  assert.equal(control.goal.turns_used, 3);
  client.close();
});

// A goal continuation is streaming (Hermes started it) when the user sends
// the next message. `status` is prompt.submit's answer for that message.
async function submitDuringGoalTurn(status, followUp) {
  const seen = [];
  let submits = 0;
  const gateway = scriptedGateway({
    'session.create': createGoalSession,
    'prompt.submit': (request, socket) => {
      submits += 1;
      if (submits === 1) {
        socket.push('message.complete', { text: 'First step done.', status: 'complete' });
        socket.push('message.start');
        socket.push('message.delta', { text: 'Goal step ' });
      } else {
        followUp(socket);
      }
      return { status: submits === 1 ? 'streaming' : status };
    },
  });
  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws', token: 't', WebSocketImpl: gateway.WebSocketImpl, env: {},
    onSessionEvent: (sessionId, kind, data) => seen.push({ kind, data }),
  });
  const first = await client.run({ message: 'go', options: {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const progress = [];
  const second = await client.run({
    storedSessionId: first.storedSessionId, message: 'new question', options: {},
    onEvent: (type, payload) => progress.push([type, payload.text || '']),
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  client.close();
  return { second, seen, progress };
}

test('a message queued behind a goal turn gets its own answer, and the goal turn keeps its reply', async () => {
  const { second, seen, progress } = await submitDuringGoalTurn('queued', (socket) => {
    socket.push('message.delta', { text: 'continues.' });
    socket.push('message.complete', { status: 'complete' });
    socket.push('message.start');
    socket.push('message.delta', { text: 'Answer to the new question.' });
    socket.push('message.complete', { status: 'complete' });
  });
  assert.equal(second.text, 'Answer to the new question.');
  const goalReplies = seen.filter((event) => event.kind === 'turn.complete').map((event) => event.data.text);
  assert.deepEqual(goalReplies, ['Goal step continues.']);
  assert.equal(progress.some(([, text]) => text === 'continues.'), false, 'the goal turn is not shown as this turn\'s progress');
});

test('a goal turn that starts before Hermes acknowledges a new message keeps its own answer', async () => {
  const seen = [];
  let submits = 0;
  const gateway = scriptedGateway({
    'session.create': createGoalSession,
    'prompt.submit': (request, socket) => {
      submits += 1;
      if (submits === 1) {
        socket.push('message.complete', { text: 'First step done.', status: 'complete' });
        return { status: 'streaming' };
      }
      // Nothing was streaming when Mia sent this, but Hermes started a goal
      // turn first and queued the message behind it.
      socket.push('message.start');
      socket.push('message.delta', { text: 'Goal answer.' });
      socket.push('message.complete', { status: 'complete' });
      socket.push('message.start');
      socket.push('message.delta', { text: 'Answer to the new question.' });
      socket.push('message.complete', { status: 'complete' });
      return { status: 'queued', text: request.params.text };
    },
  });
  const client = new HermesGatewayClient({
    url: 'ws://127.0.0.1:9121/api/ws', token: 't', WebSocketImpl: gateway.WebSocketImpl, env: {},
    onSessionEvent: (sessionId, kind, data) => seen.push({ kind, data }),
  });
  const first = await client.run({ message: 'go', options: {} });
  const second = await client.run({ storedSessionId: first.storedSessionId, message: 'new question', options: {} });
  await new Promise((resolve) => setTimeout(resolve, 20));
  client.close();
  assert.equal(second.text, 'Answer to the new question.');
  assert.deepEqual(seen.filter((event) => event.kind === 'turn.complete').map((event) => event.data.text), ['Goal answer.']);
});

test('a message Hermes folds into the streaming goal turn keeps the text streamed so far', async () => {
  const { second, seen } = await submitDuringGoalTurn('redirected', (socket) => {
    socket.push('message.delta', { text: 'now answers the new question.' });
    socket.push('message.complete', { status: 'complete' });
  });
  assert.equal(second.text, 'Goal step now answers the new question.');
  assert.equal(seen.some((event) => event.kind === 'turn.complete'), false, 'it is not also posted as a goal reply');
});


test('a previous gateway still draining after the stop skips the key cleanup', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-draining-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const lifecycle = [];
  const client = new HermesGatewayClient({
    binary: process.execPath,
    WebSocketImpl: class FakeWebSocket {},
    env: {},
    tokenFile: path.join(directory, 'gateway.token'),
    probePortImpl: async () => false,
    stopExternalGatewayImpl: async () => { lifecycle.push('external-stopped'); return true; },
    waitForGatewayExitImpl: async () => { lifecycle.push('still-running'); return false; },
    beforeSpawn: () => { lifecycle.push('stale-credentials-removed'); },
    spawnImpl: () => {
      lifecycle.push('desktop-started');
      return { unref: () => {}, once: () => {}, kill: () => {} };
    },
  });
  await client.ensureGateway();
  assert.deepEqual(lifecycle, ['external-stopped', 'still-running', 'desktop-started']);
  client.close();
});

test('waits for the gateway recorded in gateway.pid to exit', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-pid-'));
  const { spawn } = await import('node:child_process');
  const survivor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => {
    try { survivor.kill('SIGKILL'); } catch (_) { /* already gone */ }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { HERMES_HOME: home };
  assert.equal(await waitForRecordedGatewayExit(env, { timeoutMs: 50, pollMs: 10 }), true, 'no pid file');

  fs.writeFileSync(path.join(home, 'gateway.pid'), JSON.stringify({ pid: survivor.pid }));
  assert.equal(await waitForRecordedGatewayExit(env, { timeoutMs: 200, pollMs: 20 }), false, 'still running');

  setTimeout(() => survivor.kill('SIGKILL'), 50);
  assert.equal(await waitForRecordedGatewayExit(env, { timeoutMs: 3000, pollMs: 20 }), true, 'exits in time');

  fs.writeFileSync(path.join(home, 'gateway.pid'), String(survivor.pid));
  assert.equal(await waitForRecordedGatewayExit(env, { timeoutMs: 50, pollMs: 10 }), true, 'bare pid, dead');
});

test('a gateway recorded only in gateway_state.json or gateway.lock still blocks cleanup', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-records-'));
  const { spawn } = await import('node:child_process');
  const survivor = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => {
    try { survivor.kill('SIGKILL'); } catch (_) { /* already gone */ }
    fs.rmSync(home, { recursive: true, force: true });
  });
  const env = { HERMES_HOME: home };
  const wait = () => waitForRecordedGatewayExit(env, { timeoutMs: 100, pollMs: 20 });
  const state = path.join(home, 'gateway_state.json');
  const lock = path.join(home, 'gateway.lock');

  // Launch-service gateway: no gateway.pid, only a live runtime record.
  fs.writeFileSync(state, JSON.stringify({ pid: survivor.pid, gateway_state: 'running' }));
  assert.equal(await wait(), false, 'live gateway in gateway_state.json');
  fs.writeFileSync(state, JSON.stringify({ pid: survivor.pid, gateway_state: 'stopped' }));
  assert.equal(await wait(), true, 'a stopped runtime record is not a live gateway');
  fs.rmSync(state);

  fs.writeFileSync(lock, JSON.stringify({ pid: survivor.pid }));
  assert.equal(await wait(), false, 'live gateway in gateway.lock');
  fs.rmSync(lock);
  assert.equal(await wait(), true, 'no records at all is a cold start');
});

test('an unreadable gateway record is treated as a possibly running gateway', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-malformed-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { HERMES_HOME: home };
  const wait = () => waitForRecordedGatewayExit(env, { timeoutMs: 50, pollMs: 10 });
  for (const name of ['gateway.pid', 'gateway.lock', 'gateway_state.json']) {
    fs.writeFileSync(path.join(home, name), '{not json');
    assert.equal(await wait(), false, `malformed ${name}`);
    fs.writeFileSync(path.join(home, name), JSON.stringify({ gateway_state: 'running' }));
    assert.equal(await wait(), false, `${name} without a pid`);
    fs.rmSync(path.join(home, name));
  }
  assert.equal(await wait(), true);
});


test('interrupt observations separate sanitized RPC receipt from matching terminal interruption', async t => {
  for (const outcome of ['acknowledged', 'failed', 'timed_out']) await t.test(outcome, async () => {
    const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', WebSocketImpl: class {}, env: {} });
    const events = [], turn = { mode: 'own', sessionId: 'live', onEvent() {}, resolve() {}, reject() {}, text: '' };
    client.turns.set('live', turn);
    client.request = async (method, params) => {
      assert.equal(method, 'session.interrupt'); assert.deepEqual(params, { session_id: 'live' });
      if (outcome !== 'acknowledged') throw Object.assign(new Error('hidden native detail'), { code: outcome === 'timed_out' ? 'GATEWAY_REQUEST_TIMEOUT' : 5019 });
      return { status: 'interrupted', turn_isolation: true, secret: 'hidden receipt' };
    };
    const result = client.interrupt('live', { onEvidence: evidence => events.push(evidence) });
    if (outcome === 'acknowledged') await result; else await assert.rejects(result);
    assert.equal(events[0]?.status, outcome); assert.ok(!JSON.stringify(events).includes('hidden'));
    client.turns.delete('live');
    client.routeSessionEvent('other', 'message.complete', { status: 'interrupted', text: 'hidden other text' });
    assert.equal(events.length, 1);
    client.routeSessionEvent('live', 'message.complete', { status: 'interrupted', text: 'hidden terminal text', reasoning: 'hidden reasoning' });
    assert.equal(events[1]?.type, 'terminal'); assert.equal(events[1]?.status, 'interrupted');
    assert.ok(!JSON.stringify(events).includes('hidden')); client.close();
  });
});


test('interrupt real RPC deadline records timeout without waiting for a provider or leaking details', async t => {
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', WebSocketImpl: class {}, env: {} });
  t.after(() => client.close());
  const events = [], requests = [];
  client.connect = async () => {};
  client.socket = { readyState: 1, send: raw => requests.push(JSON.parse(raw)), close() {} };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = client.interrupt('live', { onEvidence: evidence => events.push(evidence) });
  const rejected = assert.rejects(pending, { code: 'GATEWAY_REQUEST_TIMEOUT' });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests.map(r => r.params), [{ session_id: 'live' }]);
  t.mock.timers.tick(9999); assert.deepEqual(events, []);
  t.mock.timers.tick(1); await rejected;
  assert.deepEqual(events, [{ type: 'receipt', status: 'timed_out' }]);
  assert.equal(client.pending.size, 0); t.mock.timers.reset();
});

test('aborted turn and explicit Stop share a receipt and only its own terminal event', async t => {
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', WebSocketImpl: class {}, env: {} });
  t.after(() => client.close());
  const events = []; let interrupts = 0;
  client.request = async method => { if (method === 'session.interrupt') { interrupts++; return { status: 'interrupted' }; } return { status: 'streaming' }; };
  const controller = new AbortController();
  const running = client.submitTurn({ sessionId: 'live' }, 'synthetic prompt', { signal: controller.signal });
  const rejected = assert.rejects(running, { name: 'AbortError' });
  await new Promise(resolve => setImmediate(resolve)); controller.abort();
  await client.interrupt('live', { onEvidence: evidence => events.push(evidence) }); await rejected;
  assert.equal(interrupts, 1); assert.deepEqual(events, [{ type: 'receipt', status: 'acknowledged' }]);
  client.routeSessionEvent('live', 'message.start', { text: 'hidden next turn' });
  client.routeSessionEvent('live', 'message.complete', { status: 'interrupted', text: 'hidden unrelated turn' });
  assert.equal(events.length, 1, 'a later started turn cannot attest the stopped turn');
  assert.equal(client.interruptObservers.size, 0);
});

test('interrupt nonacceptance and malformed receipts never attest interruption', async t => {
  for (const result of [{ status: 'not_interrupted' }, { status: 'unknown', text: 'hidden' }, undefined]) {
    const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', WebSocketImpl: class {}, env: {} });
    const events = []; client.request = async () => result;
    await client.interrupt('live', { onEvidence: evidence => events.push(evidence) });
    assert.equal(events[0].status, result?.status === 'not_interrupted' ? 'not_interrupted' : 'failed');
    client.routeSessionEvent('live', 'message.complete', { status: 'interrupted', text: 'hidden' });
    assert.equal(events.length, 1, 'no captured owned turn means no terminal attestation'); client.close();
  }
});

test('interrupt terminal observers retire on disconnect, new owned turn and the bounded deadline', async t => {
  for (const boundary of ['disconnect', 'new turn', 'deadline']) await t.test(boundary, async st => {
    const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', WebSocketImpl: class {}, env: {} });
    st.after(() => client.close());
    client.turns.set('live', { mode: 'own', sessionId: 'live', resolve() {}, reject() {} });
    const events = []; let calls = 0;
    client.request = async () => { calls++; return { status: 'interrupted' }; };
    if (boundary === 'deadline') st.mock.timers.enable({ apis: ['setTimeout'] });
    const first = client.interrupt('live', { onEvidence: event => events.push(event) });
    const duplicate = client.interrupt('live');
    await first; await duplicate; assert.equal(calls, 1);
    client.turns.delete('live');
    if (boundary === 'disconnect') client.failConnection(new Error('hidden disconnect details'));
    else if (boundary === 'new turn') client.turns.set('live', { mode: 'own', sessionId: 'live', resolve() {}, reject() {} });
    else { st.mock.timers.tick(30000); st.mock.timers.reset(); }
    client.routeSessionEvent('live', 'message.complete', { status: 'interrupted', text: 'hidden late body' });
    assert.deepEqual(events, [{ type: 'receipt', status: 'acknowledged' }]);
    assert.equal(client.interruptObservers.size, 0);
  });
});

test('interrupt never upgrades captured pending or unsolicited turns into terminal eligibility', async t => {
  for (const mode of ['pending', 'after-unsolicited']) await t.test(mode, async st => {
    const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', WebSocketImpl: class {}, env: {} });
    st.after(() => client.close());
    const turn = { mode, goalStarted: true, held: [], sessionId: 'live', text: '', resolve() {}, reject() {} };
    const events = []; client.turns.set('live', turn); client.request = async () => ({ status: 'interrupted' });
    await client.interrupt('live', { onEvidence: event => events.push(event) });
    if (mode === 'pending') client.settlePendingTurn('live', turn, 'streaming');
    else client.routeSessionEvent('live', 'message.complete', { status: 'complete', text: 'earlier unrelated turn' });
    client.routeSessionEvent('live', 'message.start', {});
    client.routeSessionEvent('live', 'message.complete', { status: 'interrupted', text: 'later owned turn' });
    assert.deepEqual(events, [{ type: 'receipt', status: 'acknowledged' }]);
  });
});

test('reconnecting to an owned listener does not reclassify it as external', async () => {
  const { EventEmitter } = await import('node:events');
  let listening = false;
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  child.kill = () => { listening = false; child.exitCode = 0; child.emit('exit', 0); };
  const client = new HermesGatewayClient({
    binary: '/fixture/hermes', token: 'fixture-token', WebSocketImpl: class {}, env: {},
    probePortImpl: async () => listening, stopExternalGatewayImpl: async () => {},
    spawnImpl: () => { listening = true; return child; },
  });
  await client.ensureGateway();
  await client.ensureGateway();
  assert.equal(client.child, child);
  assert.equal(client.externalGateway, false);
  assert.equal(await client.stopOwnedGateway(), true);
});

test('failure to signal an owned gateway retains ownership and reports failure', async () => {
  const { EventEmitter } = await import('node:events');
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  child.kill = () => { throw new Error('fixture permission denied'); };
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9127/api/ws', WebSocketImpl: class {} });
  client.child = child;
  await assert.rejects(client.stopOwnedGateway(), /could not be stopped/);
  assert.equal(client.child, child);
});

test('a gateway that never acknowledges exit cannot report successful shutdown', async () => {
  const { EventEmitter } = await import('node:events');
  const child = Object.assign(new EventEmitter(), { exitCode: null, signalCode: null });
  child.kill = () => true;
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9127/api/ws', WebSocketImpl: class {} });
  client.child = child;
  const keepAlive = setInterval(() => {}, 50);
  try {
    await assert.rejects(client.stopOwnedGateway(1), /did not exit/);
    assert.equal(client.child, child);
  } finally { clearInterval(keepAlive); }
});


for (const platform of ['win32', 'darwin', 'linux']) {
  test(`${platform} owned gateway automatically selects a bindable port`, async () => {
    let selected = false;
    let args;
    const client = new HermesGatewayClient({
      binary: '/fixture/hermes', token: 'fixture-token', WebSocketImpl: class {}, env: {}, platform,
      probePortImpl: async () => false, stopExternalGatewayImpl: async () => {},
      selectPortImpl: async preferred => { assert.equal(preferred, 9121); selected = true; return 49191; },
      spawnImpl: (_command, argv) => { args = argv; return null; },
    });
    await client.ensureGateway();
    assert.equal(selected, true);
    assert.equal(args[args.indexOf('--port') + 1], '49191');
    assert.match(client.endpoint(), /127\.0\.0\.1:49191/);
    client.close();
  });

  test(`${platform} explicit gateway ports and endpoints stay pinned`, async () => {
    for (const options of [{ port: 9219 }, { url: 'ws://127.0.0.1:9220/api/ws' }]) {
      const client = new HermesGatewayClient({
        binary: '/fixture/hermes', token: 'fixture-token', WebSocketImpl: class {}, env: {}, platform, ...options,
        probePortImpl: async () => false, stopExternalGatewayImpl: async () => {},
        selectPortImpl: async () => assert.fail('explicit ports/endpoints must stay pinned'),
        spawnImpl: () => null,
      });
      await client.ensureGateway();
      assert.match(client.endpoint(), new RegExp(`:${options.port || 9220}/`));
      client.close();
    }
  });
}

test('shutdown during Windows port selection prevents a late child launch', async () => {
  let select;
  let selecting;
  const started = new Promise(resolve => { selecting = resolve; });
  const client = new HermesGatewayClient({
    binary: '/fixture/hermes', token: 'fixture-token', WebSocketImpl: class {}, env: {}, platform: 'win32',
    probePortImpl: async () => false, stopExternalGatewayImpl: async () => {},
    selectPortImpl: () => { selecting(); return new Promise(resolve => { select = resolve; }); },
    spawnImpl: () => assert.fail('closed client cannot launch a child'),
  });
  const launching = client.ensureGateway();
  await Promise.race([started, launching]);
  assert.equal(typeof select, 'function');
  client.close();
  select(49191);
  await assert.rejects(launching, /closed/);
});


test('bind selection recovers from Windows exclusions and occupied ports only', async () => {
  const { EventEmitter } = await import('node:events');
  for (const code of ['EACCES', 'EADDRINUSE', 'EINVAL']) {
    const attempts = [];
    const choose = bindableGatewayPort(9121, () => {
      const server = new EventEmitter();
      server.listen = (options, ready) => {
        attempts.push(options);
        queueMicrotask(() => options.port === 9121
          ? server.emit('error', Object.assign(new Error('fixture bind denied'), { code })) : ready());
      };
      server.address = () => ({ port: 49191 });
      server.close = callback => callback();
      return server;
    });
    if (code === 'EINVAL') await assert.rejects(choose, { code });
    else assert.equal(await choose, 49191);
    assert.deepEqual(attempts.map(x => x.port), code === 'EINVAL' ? [9121] : [9121, 0]);
    assert.ok(attempts.every(x => x.host === '127.0.0.1' && x.exclusive));
  }
});

test('OS allocated internal gateway port is released for the gateway to bind', async () => {
  const net = await import('node:net');
  const port = await bindableGatewayPort(0);
  assert.ok(port > 0 && port < 65536);
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
  });
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

test('a failed Stop can be retried while the interrupt observation stays open', async () => {
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9121/api/ws', WebSocketImpl: class {}, env: {} });
  client.turns.set('live', { mode: 'own', sessionId: 'live', onEvent() {}, resolve() {}, reject() {}, text: '' });
  const calls = [], events = [];
  client.request = async (method, params, timeoutMs, signal) => {
    calls.push({ timeoutMs, signal });
    if (calls.length === 1) throw Object.assign(new Error('timeout'), { code: 'GATEWAY_REQUEST_TIMEOUT' });
    return { status: 'interrupted' };
  };
  const signal = new AbortController().signal;
  await assert.rejects(client.interrupt('live', { onEvidence: evidence => events.push(evidence), timeoutMs: 500, signal }));
  assert.deepEqual(await client.interrupt('live'), { status: 'interrupted' });
  assert.equal(calls.length, 2, 'the retry sends a fresh request');
  assert.equal(calls[0].timeoutMs, 500); assert.equal(calls[0].signal, signal);
  assert.deepEqual(events.map(e => e.status), ['timed_out', 'acknowledged'], 'one observation records both receipts');
  client.close();
});

test('a failed turn keeps the provider error beside the Hermes summary', async () => {
  const client = new HermesGatewayClient({ env: {} });
  const failure = new Promise((resolve, reject) => {
    const turn = { sessionId: 'limit', text: '', resolve, reject };
    client.turns.set('limit', turn);
    client.handleTurnEvent(turn, 'message.complete', {
      status: 'error',
      text: "Claude didn't answer after 3 attempts.",
      error: "You've hit your monthly spend limit",
      failure_reason: 'billing',
    });
  });
  await assert.rejects(failure, (error) => {
    assert.equal(error.message, "Claude didn't answer after 3 attempts.");
    assert.equal(error.providerError, "You've hit your monthly spend limit");
    assert.equal(error.failureReason, 'billing');
    return true;
  });
});

function connectFixture({ exitAfterMs, openAfterMs }) {
  const child = { once(name, listener) { if (name === 'exit' && exitAfterMs !== undefined) setTimeout(listener, exitAfterMs); } };
  class SlowSocket {
    constructor() {
      setTimeout(() => {
        if (Date.now() - started >= openAfterMs) this.onopen?.();
        else this.onerror?.(new Error('connection refused'));
        if (Date.now() - started < openAfterMs) this.onclose?.({ code: 1006 });
      }, 1);
    }
    close() {}
  }
  const started = Date.now();
  let clock = started;
  const client = new HermesGatewayClient({
    binary: '/tmp/hermes', env: {}, port: 9177,
    tokenFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mia-gateway-slow-')), 'gateway.token'),
    WebSocketImpl: SlowSocket, probePortImpl: async () => false, spawnImpl: () => child,
    stopExternalGatewayImpl: async () => {}, now: () => { clock += 5000; return clock; },
  });
  return client;
}

test('a runtime Mia started can take longer than the old 30 seconds to open', async () => {
  const client = connectFixture({ openAfterMs: 1500 });
  client.attachSocket = function (socket, resolve, reject) {
    socket.onopen = resolve;
    socket.onerror = reject;
  };
  await client.connect();
  client.close();
});

test('a runtime that exits while starting fails at once instead of waiting out the limit', async () => {
  const client = connectFixture({ exitAfterMs: 50, openAfterMs: 60 * 60 * 1000 });
  client.attachSocket = function (socket, resolve, reject) {
    socket.onopen = resolve;
    socket.onerror = reject;
  };
  await assert.rejects(client.connect(), /exited before it was ready/);
  client.close();
});

test('a Hermes server left running for this data folder is stopped before a new one starts, and nothing else is', { skip: process.platform === 'win32' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-ledger-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // A stand-in named like Hermes and run with "serve", and an unrelated process.
  const script = path.join(home, 'hermes');
  fs.writeFileSync(script, 'setInterval(() => {}, 1000);\n');
  const stale = spawnProcess(process.execPath, [script, 'serve', '--port', '9121'], { stdio: 'ignore' });
  const other = spawnProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => { try { stale.kill('SIGKILL'); } catch (_) {} try { other.kill('SIGKILL'); } catch (_) {} });
  await new Promise((resolve) => setTimeout(resolve, 300));
  fs.writeFileSync(path.join(home, 'spawn-ledger.json'), JSON.stringify([
    { pid: stale.pid, purpose: 'serve', port: 9121 },
    { pid: other.pid, purpose: 'serve', port: 9122 },
    { pid: 999999, purpose: 'dashboard' },
  ]));
  const exited = new Promise((resolve) => stale.once('exit', () => resolve(true)));
  const stopped = await stopStaleHermesServers({ HERMES_HOME: home }, { timeoutMs: 3000 });
  assert.deepEqual(stopped, [stale.pid], 'only the process still running hermes serve');
  assert.equal(await exited, true);
  assert.equal(other.exitCode, null, 'a recorded pid now used by something else is left alone');
  assert.deepEqual(await stopStaleHermesServers({ HERMES_HOME: home }, { timeoutMs: 100 }), [], 'nothing left to stop');
  assert.deepEqual(await stopStaleHermesServers({}, {}), [], 'no data folder, nothing read');
});

test('while its own Hermes is still starting, the client waits instead of starting a second one', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-starting-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let listening = false, probes = 0;
  const spawns = [];
  const child = { pid: 4242, exitCode: null, signalCode: null, once: () => {}, kill: () => {} };
  const client = new HermesGatewayClient({
    binary: process.execPath,
    WebSocketImpl: class FakeWebSocket {},
    env: {},
    tokenFile: path.join(directory, 'gateway.token'),
    token: 'token',
    probePortImpl: async () => { probes += 1; if (probes === 3) listening = true; return listening; },
    stopExternalGatewayImpl: async () => {},
    stopStaleServersImpl: async () => [],
    spawnImpl: () => { spawns.push(1); return child; },
  });
  client.child = child;
  await client.ensureGateway();
  assert.equal(spawns.length, 0, 'no second Hermes while the first is starting');
  assert.ok(probes >= 3, 'it waited for the first one to listen');
  child.exitCode = 1; listening = false; probes = 0;
  await client.ensureGateway();
  assert.equal(spawns.length, 1, 'once it has exited, a new one starts');
});

// A model that ends its turn with nothing written is asked once more in the
// same session; only a second empty ending reaches the chat as a failure.
function noReplyClient(replies) {
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9127/api/ws', WebSocketImpl: class {} });
  const prompts = [];
  client.request = async (method, params) => {
    if (method === 'session.create') {
      setImmediate(() => {
        const info = { model: 'deepseek-flash', provider: 'deepseek' };
        client.sessionInfo.set('live', info);
        client.sessionReadyWaiters.get('live')?.resolve(info);
      });
      return { session_id: 'live', stored_session_id: 'stored', info: { model: 'deepseek-flash', provider: 'deepseek' } };
    }
    if (method === 'prompt.submit') {
      prompts.push(params.text);
      const turn = client.turns.get('live');
      if (prompts.length === 1) client.routeSessionEvent('live', 'tool.start', { name: 'read_file' });
      setImmediate(() => client.handleTurnEvent(turn, 'message.complete', { text: replies.shift(), status: 'complete' }));
      return { status: 'streaming' };
    }
    return {};
  };
  return { client, prompts };
}

test('a turn that ends with no reply is asked once more in the same session', async () => {
  const { client, prompts } = noReplyClient(['', 'Here is what I did.']);
  const result = await client.run({ message: 'do the work', options: { model: 'deepseek-flash', provider: 'deepseek' } });
  assert.equal(result.text, 'Here is what I did.');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0], 'do the work');
  assert.match(prompts[1], /ended without a reply/);
  client.close();
});

test('a second empty ending fails with the step count, and is not asked a third time', async () => {
  const { client, prompts } = noReplyClient(['', '']);
  await assert.rejects(
    client.run({ message: 'do the work', options: { model: 'deepseek-flash', provider: 'deepseek' } }),
    (error) => error.code === 'HERMES_NO_REPLY_TEXT' && error.steps === 1
  );
  assert.equal(prompts.length, 2);
  client.close();
});

test("Hermes' own no-reply notice fails the turn without asking again", async () => {
  const notice = "⚠️ No reply: deepseek-flash didn't produce a reply this time, even after retries. Send `continue` to try again, or switch models with /model.";
  const { client, prompts } = noReplyClient([notice]);
  await assert.rejects(
    client.run({ message: 'do the work', options: { model: 'deepseek-flash', provider: 'deepseek' } }),
    (error) => error.code === 'HERMES_NO_REPLY_TEXT' && error.steps === 1
  );
  assert.equal(prompts.length, 1);
  client.close();
});

// A kept chat on a scripted runtime: every turn reports how full the chat is.
function idleCompactClient({ used, max = 250000, quietMs = 5, compress = async () => ({ status: 'compressed' }) }) {
  const client = new HermesGatewayClient({ url: 'ws://127.0.0.1:9127/api/ws', WebSocketImpl: class {}, idleCompactQuietMs: quietMs });
  const calls = [];
  client.request = async (method, params) => {
    calls.push(method);
    if (method === 'session.create') return { session_id: 'live', stored_session_id: 'stored', info: { model: 'm', provider: 'p' } };
    if (method === 'session.resume') return { session_id: 'live', session_key: params.session_id, info: { model: 'm', provider: 'p' } };
    if (method === 'session.compress') return compress();
    if (method === 'prompt.submit') {
      client.noteContextUsage('live', { context_used: used, context_max: max });
      client.handleTurnEvent(client.turns.get('live'), 'message.complete', { text: 'ok', status: 'complete' });
      return { status: 'streaming' };
    }
    return {};
  };
  return { client, calls };
}
const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));

test('a kept chat that is getting full is compacted in the background once it is quiet', async () => {
  // Hermes would compact this chat at 187,500 tokens; 70% of that is 131,250.
  const { client, calls } = idleCompactClient({ used: 140000 });
  await client.run({ message: 'hello', options: { compactWhenIdle: true } });
  assert.equal(calls.includes('session.compress'), false, 'the reply does not wait for it');
  await pause(30);
  assert.equal(calls.filter(method => method === 'session.compress').length, 1);
  assert.equal(client.idleCompactions.size, 0);
  client.close();
});

test('a chat with room left, or one that starts fresh every turn, is left alone', async () => {
  const roomy = idleCompactClient({ used: 120000 });
  await roomy.client.run({ message: 'hello', options: { compactWhenIdle: true } });
  const fresh = idleCompactClient({ used: 140000 });
  await fresh.client.run({ message: 'hello', options: {} });
  await pause(30);
  assert.equal(roomy.calls.includes('session.compress'), false);
  assert.equal(fresh.calls.includes('session.compress'), false);
  roomy.client.close();
  fresh.client.close();
});

test('a message sent before the quiet moment is over calls the compaction off', async () => {
  const { client, calls } = idleCompactClient({ used: 140000, quietMs: 40 });
  await client.run({ message: 'one', options: { compactWhenIdle: true } });
  client.sessionContext.clear();
  client.request = ((request) => async (method, params) => {
    if (method === 'prompt.submit') {
      calls.push(method);
      client.handleTurnEvent(client.turns.get('live'), 'message.complete', { text: 'ok', status: 'complete' });
      return { status: 'streaming' };
    }
    return request(method, params);
  })(client.request);
  await client.run({ storedSessionId: 'stored', message: 'two', options: { compactWhenIdle: true } });
  await pause(80);
  assert.equal(calls.includes('session.compress'), false);
  client.close();
});

test('a message sent while the chat is being compacted goes in right after it', async () => {
  let finish;
  const { client, calls } = idleCompactClient({
    used: 140000,
    compress: () => new Promise((resolve) => { finish = () => resolve({ status: 'compressed' }); }),
  });
  await client.run({ message: 'one', options: { compactWhenIdle: true } });
  await pause(30);
  assert.equal(calls.at(-1), 'session.compress');
  const second = client.run({ storedSessionId: 'stored', message: 'two', options: { compactWhenIdle: true } });
  await pause(20);
  assert.equal(calls.at(-1), 'session.compress', 'nothing is sent while the summary is written');
  finish();
  assert.equal((await second).text, 'ok');
  assert.deepEqual(calls.slice(-2), ['session.resume', 'prompt.submit']);
  client.close();
});

test('a compaction the runtime refuses is dropped quietly, and Stop ends a wait for one', async () => {
  const refused = idleCompactClient({ used: 140000, compress: async () => { throw Object.assign(new Error('session busy'), { code: 4009 }); } });
  await refused.client.run({ message: 'one', options: { compactWhenIdle: true } });
  await pause(30);
  assert.equal(refused.client.idleCompactions.size, 0);
  refused.client.close();

  const slow = idleCompactClient({ used: 140000, compress: () => new Promise(() => {}) });
  await slow.client.run({ message: 'one', options: { compactWhenIdle: true } });
  await pause(30);
  const stop = new AbortController();
  const waiting = slow.client.run({ storedSessionId: 'stored', message: 'two', options: { compactWhenIdle: true }, signal: stop.signal });
  stop.abort();
  await assert.rejects(waiting);
  assert.equal(slow.calls.filter(method => method === 'prompt.submit').length, 1);
  slow.client.close();
});
