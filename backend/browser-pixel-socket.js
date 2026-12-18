'use strict';
const { randomUUID } = require('node:crypto');
const { WebSocketServer } = require('ws');

// The authenticated viewer is the only consumer of the active tab's pixels.
// One pending bridge read per viewer. Slow connections skip intermediate frames.
function attach(server, { authenticate, call, available, inputs, commands }) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    if (req.url.split('?')[0] !== '/api/browser-view/socket') return;
    const principal = available() && req.headers.origin && authenticate(req);
    if (!principal) return socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    wss.handleUpgrade(req, socket, head, (ws) => serve(ws, () => authenticate(req) === principal));
  });
  function serve(ws, valid) {
    const client = randomUUID();
    let width = 0,
      height = 0,
      after = 0,
      alive = true,
      pumping = false,
      pending = 0,
      queue = Promise.resolve();
    function close() {
      if (!alive) return;
      alive = false;
      clearInterval(check);
      call('release', { client }).catch(() => {});
    }
    const check = setInterval(() => {
      if (!valid()) ws.terminate();
    }, 5000);
    check.unref();
    ws.on('close', close);
    ws.on('error', () => {
      close();
      ws.terminate();
    });
    async function pump() {
      if (pumping) return;
      pumping = true;
      try {
        while (alive && ws.readyState === 1) {
          if (ws.bufferedAmount > 512 * 1024) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            continue;
          }
          const frame = await call('frame', { client, after, width, height, delta: true }, 5000);
          if (!alive || ws.readyState !== 1) break;
          if (!frame?.data && !frame?.unchanged) continue;
          const { data, ...meta } = frame;
          const header = Buffer.from(JSON.stringify(meta));
          const length = Buffer.alloc(4);
          length.writeUInt32BE(header.length);
          ws.send(Buffer.concat([length, header, Buffer.from(data || '', 'base64')]));
          after = frame.seq;
        }
      } catch {
        ws.close(1011, 'Viewer unavailable');
      }
    }
    ws.on('message', (raw, binary) => {
      if (binary || !alive) return;
      let m;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!m || typeof m !== 'object') return;
      if (m.type === 'size') {
        if (!Number.isInteger(m.width) || !Number.isInteger(m.height)) return;
        width = Math.max(320, Math.min(1920, m.width));
        height = Math.max(240, Math.min(1200, m.height));
        pump();
        return;
      }
      let method, params;
      if (m.type === 'input' && inputs.has(m.input?.type)) {
        const { type, x, y, dx, dy, text, key, modifiers, tabId, documentId } = m.input;
        if (!Number.isSafeInteger(tabId) || !Number.isSafeInteger(documentId)) return;
        const number = (v) => (Number.isFinite(v) ? Math.max(-8192, Math.min(8192, v)) : 0);
        method = 'input';
        params = {
          client,
          tabId,
          documentId,
          type,
          x: number(x),
          y: number(y),
          dx: number(dx),
          dy: number(dy),
          text: typeof text === 'string' ? text.slice(0, 2000) : '',
          key: typeof key === 'string' ? key.slice(0, 40) : '',
          modifiers: Array.isArray(modifiers)
            ? modifiers.slice(0, 4).filter((v) => typeof v === 'string')
            : [],
        };
      } else if (m.type === 'command' && commands.has(m.action)) {
        method = m.action;
        params = { id: Number(m.id) || 0, value: typeof m.value === 'string' ? m.value.slice(0, 4000) : '' };
      } else return;
      if (++pending > 128) return ws.terminate();
      queue = queue
        .then(async () => {
          if (!alive) return;
          if (!valid()) return ws.terminate();
          await call(method, params);
          if (method !== 'input' && ws.readyState === 1) ws.send('changed');
        })
        .catch(() => ws.close(1011, 'Input unavailable'))
        .finally(() => pending--);
    });
  }
  return wss;
}
module.exports = { attach };
