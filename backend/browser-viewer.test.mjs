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
      const header = Buffer.alloc(4); header.writeUInt32BE(body.length, 0);
      setImmediate(() => socket.emit('data', Buffer.concat([header, body])));
    };
    setImmediate(() => socket.emit('connect'));
    return socket;
  };
  return { sent, connect };
}

test('viewer calls carry the backend-only viewer token over the bridge', async () => {
  const bridge = fakeBridge({ seq: 3, data: 'abc', width: 800, height: 600 });
  const viewer = createBrowserViewer({ socketPath: '/tmp/x.sock', tokenPath: '/tmp/x.token', viewerToken: 'viewer-secret', connect: bridge.connect, readFile: () => 'bridge-token\n' });
  const frame = await viewer.call('frame', { after: 2 });
  assert.deepEqual(frame, { seq: 3, data: 'abc', width: 800, height: 600 });
  const request = bridge.sent[0];
  assert.equal(request.method, 'viewer.frame', 'only viewer.* methods, never the bots\' protocol');
  assert.equal(request.token, 'bridge-token');
  assert.equal(request.params.viewer_token, 'viewer-secret');
  assert.equal(request.params.after, 2);
});

test('without the viewer token the web browser is reported unavailable', async () => {
  const viewer = createBrowserViewer({ socketPath: '/tmp/x.sock', tokenPath: '/tmp/x.token', viewerToken: '' });
  assert.equal(viewer.available(), false);
  await assert.rejects(viewer.call('state'), { status: 503 });
});
