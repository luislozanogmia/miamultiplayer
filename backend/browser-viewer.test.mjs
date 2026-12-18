import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createBrowserViewer } = require('./browser-viewer.js');

// A fake bridge socket that records the request and answers with `result`.
function fakeBridge(result) {
  const sent = [];
  const connect = () => {
    const socket = new EventEmitter();
    socket.destroy = () => {};
    socket.write = (data) => {
      sent.push(JSON.parse(data.subarray(4).toString('utf8')));
      const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: sent.at(-1).id, result }));
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length, 0);
      setImmediate(() => socket.emit('data', Buffer.concat([header, body])));
    };
    setImmediate(() => socket.emit('connect'));
    return socket;
  };
  return { sent, connect };
}

test('viewer calls carry the backend-only viewer token over the bridge', async () => {
  const bridge = fakeBridge({ seq: 3, data: 'abc', width: 800, height: 600 });
  const viewer = createBrowserViewer({
    socketPath: '/tmp/x.sock',
    tokenPath: '/tmp/x.token',
    viewerToken: 'viewer-secret',
    connect: bridge.connect,
    readFile: () => 'bridge-token\n',
  });
  const frame = await viewer.call('frame', { after: 2 });
  assert.deepEqual(frame, { seq: 3, data: 'abc', width: 800, height: 600 });
  const request = bridge.sent[0];
  assert.equal(request.method, 'viewer.frame', "only viewer.* methods, never the bots' protocol");
  assert.equal(request.token, 'bridge-token');
  assert.equal(request.params.viewer_token, 'viewer-secret');
  assert.equal(request.params.after, 2);
});

test('without the viewer token the web browser is reported unavailable', async () => {
  const viewer = createBrowserViewer({
    socketPath: '/tmp/x.sock',
    tokenPath: '/tmp/x.token',
    viewerToken: '',
  });
  assert.equal(viewer.available(), false);
  await assert.rejects(viewer.call('state'), { status: 503 });
});

test('browser pixels and tab details require interactive auth, including fallback requests', async (t) => {
  const express = require('express');
  const app = express();
  const viewer = createBrowserViewer();
  app.use(
    viewer.router(express, {
      requireAuth: (_req, _res, next) => next(),
      requireInteractiveAuth: (req, res, next) => (req.headers.cookie ? next() : res.sendStatus(401)),
    }),
  );
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port;
  for (const path of ['/state', '/frame']) {
    assert.equal((await fetch(url + path, { headers: { authorization: 'Bearer test' } })).status, 401);
  }
  const response = await fetch(url + '/input', {
    method: 'POST',
    headers: { cookie: 'session=test', 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'click', tabId: 1 }),
  });
  assert.equal(response.status, 400);
});

test(
  'viewer socket requires an origin, checks revocation, and releases on disconnect',
  { timeout: 5000 },
  async (t) => {
    const { once } = require('node:events');
    const WebSocket = require('ws');
    const server = require('node:http').createServer();
    const calls = [];
    let valid = true;
    require('./browser-pixel-socket').attach(server, {
      authenticate: (req) => (valid && req.headers.origin === 'https://viewer.test' ? 'owner' : null),
      available: () => true,
      inputs: new Set(['text']),
      commands: new Set(['reload']),
      call: async (method, params) => {
        calls.push({ method, params });
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const url = 'ws://127.0.0.1:' + server.address().port + '/api/browser-view/socket';
    for (const origin of [undefined, 'https://other.test']) {
      const bad = new WebSocket(url, { origin });
      const [, response] = await once(bad, 'unexpected-response');
      assert.equal(response.statusCode, 401);
      response.resume();
    }
    const ws = new WebSocket(url, { origin: 'https://viewer.test' });
    await once(ws, 'open');
    ws.send(JSON.stringify({ type: 'input', input: { type: 'text', tabId: 1 } }));
    ws.send(JSON.stringify({ type: 'input', input: { type: 'text', tabId: 1, documentId: 2, text: '@' } }));
    ws.send(JSON.stringify({ type: 'command', action: 'reload' }));
    await once(ws, 'message');
    assert.deepEqual(
      calls.map((c) => c.method),
      ['input', 'reload'],
    );
    assert.equal(calls[0].params.documentId, 2);
    valid = false;
    ws.send(JSON.stringify({ type: 'command', action: 'reload' }));
    await once(ws, 'close');
    assert.deepEqual(
      calls.map((c) => c.method),
      ['input', 'reload', 'release'],
    );
  },
);
