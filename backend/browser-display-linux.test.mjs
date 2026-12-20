import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

// Registered only by the Linux adapter: private display ownership is OS-specific.
if (process.platform !== 'linux') throw Error('This suite requires Linux');

test(
  'viewer socket requires an origin, checks revocation, and releases on disconnect',
  { timeout: 5000 },
  async (t) => {
    const { once } = require('node:events');
    const WebSocket = require('ws');
    const server = require('node:http').createServer();
    const fs = require('node:fs');
    const path = require('node:path');
    const net = require('node:net');
    const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'display-'));
    const before = { DISPLAY: process.env.DISPLAY, XAUTHORITY: process.env.XAUTHORITY };
    process.env.DISPLAY = ':777';
    process.env.XAUTHORITY = path.join(dir, 'auth');
    fs.writeFileSync(path.join(dir, 'display'), ':777');
    const rfb = net.createServer((socket) => socket.pipe(socket));
    rfb.listen(path.join(dir, 'rfb.sock'));
    await once(rfb, 'listening');
    t.after(() => {
      rfb.close();
      fs.rmSync(dir, { recursive: true, force: true });
      for (const [key, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    let valid = true;
    require('./browser-display').attach(server, {
      dir,
      trustedOrigins: new Set(['https://viewer.test']),
      authenticate: (req) => (valid && req.headers.cookie === 'session=owner' ? 'owner' : null),
      available: () => true,
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => server.close());
    const url = 'ws://127.0.0.1:' + server.address().port + '/api/browser-view/socket';
    const headers = { cookie: 'session=owner' };
    for (const route of ['socket', 'wheel']) {
      for (const origin of [undefined, 'null', 'https://other.test', 'http://viewer.test', 'https://viewer.test:8443']) {
        const bad = new WebSocket(url.replace(/socket$/, route), { origin, headers });
        const [, response] = await once(bad, 'unexpected-response');
        assert.equal(response.statusCode, 401);
        response.resume();
      }
    }
    fs.chmodSync(dir, 0o755);
    const denied = new WebSocket(url, { origin: 'https://viewer.test', headers });
    const [, response] = await once(denied, 'unexpected-response');
    assert.equal(response.statusCode, 401);
    response.resume();
    fs.chmodSync(dir, 0o700);
    const ws = new WebSocket(url, { origin: 'https://viewer.test', headers });
    await once(ws, 'open');
    ws.send(Buffer.from('RFB 003.008\n'));
    assert.equal((await once(ws, 'message'))[0].toString(), 'RFB 003.008\n');
    valid = false;
    await once(ws, 'close');
  },
);
