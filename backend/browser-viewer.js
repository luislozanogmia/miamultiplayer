'use strict';

// Mia in a web page (no desktop shell) shows and drives the desktop browser
// running beside this backend: it asks the shell's browser bridge for the tab
// in front's latest frame and sends the person's input back. Each call carries
// the viewer token the shell gave only to this backend, so bots, which can
// reach the bridge with its own token, cannot use these calls.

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
    const token = String(readFile(tokenPath, 'utf8')).trim();
    const request = { jsonrpc: '2.0', id: nextId++, token, method: `viewer.${method}`, params: { ...params, viewer_token: viewerToken } };
    return new Promise((resolve, reject) => {
      const socket = connect(socketPath);
      const body = Buffer.from(JSON.stringify(request), 'utf8');
      const header = Buffer.alloc(4);
      header.writeUInt32BE(body.length, 0);
      let buffer = Buffer.alloc(0);
      const timer = setTimeout(() => { socket.destroy(); reject(Object.assign(new Error('Mia browser did not answer.'), { status: 504 })); }, timeoutMs);
      const finish = (error, value) => { clearTimeout(timer); socket.destroy(); if (error) reject(error); else resolve(value); };
      socket.on('connect', () => socket.write(Buffer.concat([header, body])));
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
        if (response.error) return finish(Object.assign(new Error(String(response.error.message || 'Mia browser refused.')), { status: 502 }));
        finish(null, response.result);
      });
    });
  }

  const COMMANDS = new Set(['navigate', 'select', 'new', 'close', 'back', 'forward', 'reload']);
  const INPUTS = new Set(['click', 'down', 'up', 'move', 'wheel', 'text', 'key']);

  // Routes for the web page. Reads need a signed-in person; input and
  // navigation need an interactive one, like any other action in the app.
  function router(express, { requireAuth, requireInteractiveAuth }) {
    const routes = express.Router();
    const send = (res, promise) => promise.then((value) => res.json(value || {}), (error) => res.status(error.status || 500).json({ error: error.message }));
    routes.get('/available', requireAuth, (_req, res) => res.json({ available: available() }));
    routes.get('/state', requireInteractiveAuth, (_req, res) => send(res, call('state')));
    // Waits up to 250 ms in the shell for a frame newer than `after`.
    routes.get('/frame', requireInteractiveAuth, (req, res) => send(res, call('frame', {
      after: Number(req.query.after) || 0, width: Number(req.query.w) || 0, height: Number(req.query.h) || 0,
      client: String(req.query.client || '').slice(0, 64),
    }, 4000)));
    routes.post('/input', requireInteractiveAuth, express.json({ limit: '16kb' }), (req, res) => {
      const body = req.body || {};
      if (!Number.isSafeInteger(body.tabId) || !Number.isSafeInteger(body.documentId)) return res.status(400).json({ error: 'missing browser frame' });
      if (!INPUTS.has(body.type)) return res.status(400).json({ error: 'unknown input' });
      return send(res, call('input', {
        tabId: body.tabId, documentId: body.documentId, type: body.type, x: Number(body.x) || 0, y: Number(body.y) || 0, dx: Number(body.dx) || 0, dy: Number(body.dy) || 0,
        text: typeof body.text === 'string' ? body.text.slice(0, 2000) : '', key: typeof body.key === 'string' ? body.key.slice(0, 40) : '',
        modifiers: Array.isArray(body.modifiers) ? body.modifiers.slice(0, 4).map(String) : [],
        client: typeof body.client === 'string' ? body.client.slice(0, 64) : '',
      }));
    });
    routes.post('/command', requireInteractiveAuth, express.json({ limit: '16kb' }), (req, res) => {
      const body = req.body || {};
      if (!COMMANDS.has(body.action)) return res.status(400).json({ error: 'unknown command' });
      return send(res, call(body.action, { value: typeof body.value === 'string' ? body.value.slice(0, 4000) : '', id: Number(body.id) || 0 }));
    });
    return routes;
  }

  function attachSocket(server, { authenticate }) {
    return require('./browser-pixel-socket').attach(server, {
      authenticate, call, available, inputs: INPUTS, commands: COMMANDS,
    });
  }
  return { available, call, router, attachSocket };
}

module.exports = { createBrowserViewer };
