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
  const bridge = fakeBridge({ activeId: 3, tabs: [], groups: [] });
  const viewer = createBrowserViewer({
    socketPath: '/tmp/x.sock',
    tokenPath: '/tmp/x.token',
    viewerToken: 'viewer-secret',
    connect: bridge.connect,
    readFile: () => 'bridge-token\n',
  });
  const state = await viewer.call('state');
  assert.deepEqual(state, { activeId: 3, tabs: [], groups: [] });
  const request = bridge.sent[0];
  assert.equal(request.method, 'viewer.state', "only viewer.* methods, never the bots' protocol");
  assert.equal(request.token, 'bridge-token');
  assert.equal(request.params.viewer_token, 'viewer-secret');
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

test('interactive commands require cookie auth and retired frame routes are absent', async (t) => {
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
  for (const path of ['/state']) {
    assert.equal((await fetch(url + path, { headers: { authorization: 'Bearer test' } })).status, 401);
  }
  const response = await fetch(url + '/command', {
    method: 'POST',
    headers: { cookie: 'session=test', 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'click', tabId: 1 }),
  });
  assert.equal(response.status, 400);
  for (const [method, path] of [
    ['POST', '/input'],
    ['GET', '/frame'],
  ]) {
    assert.equal((await fetch(url + path, { method, headers: { cookie: 'session=test' } })).status, 404);
  }
});
