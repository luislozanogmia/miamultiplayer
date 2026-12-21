'use strict';

// Chat commands use the private shell token. The display has its own
// interactive, owner-only WebSocket boundary and never accepts bot tokens.
const { platformAdmission } = require('./platform-admission');
const fs = require('fs');
const net = require('net');

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

function createBrowserViewer({
  socketPath = process.env.GHOST_MIA_SOCKET,
  tokenPath = process.env.GHOST_MIA_TOKEN_FILE,
  viewerToken,
  connect = net.createConnection,
  readFile = fs.readFileSync,
} = {}) {
  let nextId = 1;
  const available = () => !!(socketPath && tokenPath && viewerToken);

  function call(method, params = {}, timeoutMs = 5000) {
    if (!available()) return Promise.reject(Object.assign(new Error('Mia browser is not available here.'), { status: 503 }));
    let finished = () => {};
    try {
      if (['input', 'navigate', 'select', 'new', 'close', 'back', 'forward', 'reload'].includes(method)) finished = platformAdmission.enter();
    } catch (error) { return Promise.reject(Object.assign(error, { status: 503 })); }
    let token;
    try { token = String(readFile(tokenPath, 'utf8')).trim(); }
    catch (error) { finished(); return Promise.reject(error); }
    let issued = false, acknowledged = false;
    const request = { jsonrpc: '2.0', id: nextId++, token, method: `viewer.${method}`, params: { ...params, viewer_token: viewerToken } };
    return new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      const body = Buffer.from(JSON.stringify(request), 'utf8');
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length, 0);
      let buffer = Buffer.alloc(0);
      const timer = setTimeout(() => { socket.destroy(); reject(Object.assign(new Error('Mia browser did not answer.'), { status: 504 })); }, timeoutMs);
      const finish = (error, value) => { clearTimeout(timer); socket.destroy(); if (error) reject(error); else resolve(value); };
      socket.on('connect', () => { issued = true; socket.write(Buffer.concat([header, body])); });
      socket.on('error', () => finish(Object.assign(new Error('Mia browser is not available here.'), { status: 503 })));
      socket.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
        if (buffer.length < 4) return;
        const length = buffer.readUInt32BE(0);
        if (length > MAX_RESPONSE_BYTES) return finish(Object.assign(new Error('Mia browser answer was too large.'), { status: 502 }));
        if (buffer.length < length + 4) return;
        let response;
        try { response = JSON.parse(buffer.subarray(4, length + 4).toString('utf8')); } catch (_) {
          return finish(Object.assign(new Error('Mia browser answer was unreadable.'), { status: 502 }));
        }
        if (response?.jsonrpc !== '2.0' || response.id !== request.id || (!Object.hasOwn(response, 'result') && !response.error)) return finish(Object.assign(new Error('Mia browser answer did not match.'), { status: 502 }));
        acknowledged = true;
        if (response.error) return finish(Object.assign(new Error(String(response.error.message || 'Mia browser refused.')), { status: 502 }));
        finish(null, response.result);
      });
    }).finally(() => {
      // A timeout or broken socket may leave a browser mutation running.
      // Retain its activity lease until explicit lifecycle reconciliation.
      if (!issued || acknowledged) finished();
    });
  }

  const COMMANDS = new Set(['navigate', 'select', 'new', 'close', 'back', 'forward', 'reload']);
  // Routes for the web page. Reads need a signed-in person; input and
  // navigation need an interactive one, like any other action in the app.
  function router(express, { requireAuth, requireInteractiveAuth }) {
    const routes = express.Router();
    const send = (res, promise) => promise.then((value) => res.json(value || {}), (error) => res.status(error.status || 500).json({ error: error.message }));
    routes.get('/available', requireAuth, (_req, res) => res.json({ available: available() }));
    routes.get('/state', requireInteractiveAuth, (_req, res) => send(res, call('state')));
    routes.post('/command', requireInteractiveAuth, express.json({ limit: '16kb' }), (req, res) => {
      const body = req.body || {};
      if (!COMMANDS.has(body.action)) return res.status(400).json({ error: 'unknown command' });
      return send(res, call(body.action, { value: typeof body.value === 'string' ? body.value.slice(0, 4000) : '', id: Number(body.id) || 0 }));
    });
    return routes;
  }

  function attachSocket(server, { authenticate, trustedOrigins }) {
    return require('./browser-display').attach(server, { authenticate, available, trustedOrigins });
  }
  return { available, call, router, attachSocket };
}

module.exports = { createBrowserViewer };
