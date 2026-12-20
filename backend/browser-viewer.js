'use strict';

// Mia in a web page (no desktop shell) shows and drives the desktop browser
// running beside this backend: it asks the shell's browser bridge for the tab
// in front's latest frame and sends the person's input back. Each call carries
// the viewer token the shell gave only to this backend, so bots, which can
// reach the bridge with its own token, cannot use these calls.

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
  const INPUTS = new Set(['click', 'down', 'up', 'move', 'wheel', 'text', 'key']);

  // Routes for the web page. Reads need a signed-in person; input and
  // navigation need an interactive one, like any other action in the app.
  function router(express, { requireAuth, requireInteractiveAuth }) {
    const routes = express.Router();
    const send = (res, promise) => promise.then((value) => res.json(value || {}), (error) => res.status(error.status || 500).json({ error: error.message }));
    routes.get('/available', requireAuth, (_req, res) => res.json({ available: available() }));
    routes.get('/state', requireAuth, (_req, res) => send(res, call('state')));
    // Waits up to ~1.5 s in the shell for a frame newer than `after`.
    routes.get('/frame', requireAuth, (req, res) => send(res, call('frame', {
      after: Number(req.query.after) || 0, width: Number(req.query.w) || 0, height: Number(req.query.h) || 0,
      client: String(req.query.client || '').slice(0, 64),
    }, 4000)));
    // The page itself, as rrweb events since `after` (a full copy first).
    routes.get('/mirror', requireAuth, (req, res) => send(res, call('mirror', {
      after: Number(req.query.after) || 0, width: Number(req.query.w) || 0, height: Number(req.query.h) || 0,
      client: String(req.query.client || '').slice(0, 64),
    }, 8000)));
    routes.post('/input', requireInteractiveAuth, express.json({ limit: '16kb' }), (req, res) => {
      const body = req.body || {};
      if (!INPUTS.has(body.type)) return res.status(400).json({ error: 'unknown input' });
      return send(res, call('input', {
        type: body.type, x: Number(body.x) || 0, y: Number(body.y) || 0, dx: Number(body.dx) || 0, dy: Number(body.dy) || 0,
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

  // One live connection per open web view: page changes are pushed the
  // moment the desktop browser has them, and clicks, keys and navigation come
  // back over the same line, in order. The HTTP routes above stay as the
  // fallback.
  const SOCKET_PATH = '/api/browser-view/socket';
  function attachSocket(server, { authenticate }) {
    const { WebSocketServer } = require('ws');
    const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
    server.on('upgrade', (request, socket, head) => {
      let pathname = '';
      try { pathname = new URL(request.url, 'http://localhost').pathname; } catch (_) { return; }
      if (pathname !== SOCKET_PATH) return;
      if (!available() || !authenticate(request)) { socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); socket.destroy(); return; }
      wss.handleUpgrade(request, socket, head, (ws) => serve(ws, request));
    });
    return wss;
  }

  function serve(ws, request) {
    let client = '';
    try { client = String(new URL(request.url, 'http://localhost').searchParams.get('client') || '').slice(0, 64); } catch (_) { /* none */ }
    const view = { after: 0, width: 0, height: 0, open: true };
    const sendJson = (payload) => { if (ws.readyState === 1) ws.send(JSON.stringify(payload)); };
    ws.on('close', () => { view.open = false; });
    ws.on('error', () => { view.open = false; });
    // Page changes: the desktop browser answers as soon as it has any (or
    // after a second with none), and the next ask goes out at once.
    (async () => {
      while (view.open) {
        try {
          const next = await call('mirror', { after: view.after, width: view.width, height: view.height, client }, 8000);
          if (!view.open) break;
          if (next && (next.events.length || next.reset)) sendJson({ type: 'mirror', reset: !!next.reset, events: next.events, seq: next.seq });
          if (next) view.after = next.seq;
        } catch (error) {
          sendJson({ type: 'error', message: error.message });
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
      }
    })();
    // The person's input and navigation, one at a time in the order sent.
    let queue = Promise.resolve();
    ws.on('message', (raw) => {
      let message;
      try { message = JSON.parse(String(raw)); } catch (_) { return; }
      if (!message || typeof message !== 'object') return;
      if (message.type === 'size') {
        view.width = Number(message.width) || 0; view.height = Number(message.height) || 0;
        return;
      }
      if (message.type === 'input' && INPUTS.has(message.input && message.input.type)) {
        const input = message.input;
        queue = queue.then(() => call('input', {
          type: input.type, x: Number(input.x) || 0, y: Number(input.y) || 0, dx: Number(input.dx) || 0, dy: Number(input.dy) || 0,
          text: typeof input.text === 'string' ? input.text.slice(0, 2000) : '', key: typeof input.key === 'string' ? input.key.slice(0, 40) : '',
          modifiers: Array.isArray(input.modifiers) ? input.modifiers.slice(0, 4).map(String) : [], client,
        })).catch(() => {});
        return;
      }
      if (message.type === 'command' && COMMANDS.has(message.action)) {
        queue = queue.then(() => call(message.action, {
          value: typeof message.value === 'string' ? message.value.slice(0, 4000) : '', id: Number(message.id) || 0,
        })).then(() => sendJson({ type: 'changed' })).catch(() => {});
      }
    });
  }

  return { available, call, router, attachSocket };
}

module.exports = { createBrowserViewer };
