'use strict';
const { platformAdmission } = require('./platform-admission');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { WebSocketServer, createWebSocketStream } = require('ws');

// Only a fresh private display made by the single-owner VM launcher qualifies.
// Neither the display name nor a socket path is accepted from a web request.
function attach(server, { authenticate, available, trustedOrigins, dir = process.env.MIA_FULL_BROWSER_DIR }) {
  const ws = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1048576 });
  function privateDisplay() {
    if (!dir || process.platform !== 'linux') return false;
    try {
      const st = fs.lstatSync(dir);
      return (
        st.isDirectory() &&
        st.uid === process.getuid() &&
        !(st.mode & 0o077) &&
        process.env.XAUTHORITY === path.join(dir, 'auth') &&
        fs.readFileSync(path.join(dir, 'display'), 'utf8').trim() === process.env.DISPLAY
      );
    } catch {
      return false;
    }
  }
  server.on('upgrade', (req, s, h) => {
    const route = req.url.split('?')[0];
    if (!['/api/browser-view/socket', '/api/browser-view/wheel'].includes(route)) return;
    const origin = req.headers.origin;
    const owner = typeof origin === 'string' && trustedOrigins?.has(origin.toLowerCase()) && privateDisplay() && available() && authenticate(req);
    if (!owner) return s.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
    let finish;
    try { finish = platformAdmission.enter(); }
    catch { return s.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nCache-Control: no-store\r\n\r\n'); }
    // This binary display protocol cannot yet attest individual operations.
    // Keep the accepted connection busy rather than treating read polling as
    // proof that new keyboard/wheel input cannot arrive during maintenance.
    s.once('close', finish);
    ws.handleUpgrade(req, s, h, (w) => {
      const wheel = route.endsWith('/wheel');
      const b = net.connect(path.join(dir, wheel ? 'wheel.sock' : 'rfb.sock'));
      const check = setInterval(() => {
        if (!privateDisplay() || authenticate(req) !== owner) stop();
      }, 3000);
      check.unref();
      function stop() {
        clearInterval(check);
        b.destroy();
        if (w.readyState < 2) w.terminate();
      }
      for (const x of [w, b]) x.on('error', stop).on('close', stop);
      if (wheel) {
        b.on('connect', () => {
          if (w.readyState === 1) w.send('ready');
        });
        w.on('message', (data, binary) => {
          if (binary || data.length > 512 || b.writableLength > 65536) return;
          try {
            const { type, width, height, x, y, dx, dy } = JSON.parse(data);
            if (type === 'resize') {
              if ([width, height].every((v) => Number.isSafeInteger(v) && v > 0))
                b.write(JSON.stringify({ type, width, height }) + '\n');
              return;
            }
            if ([x, y, dx, dy].every(Number.isFinite)) b.write(JSON.stringify({ x, y, dx, dy }) + '\n');
          } catch {}
        });
      } else {
        const a = createWebSocketStream(w);
        a.on('error', stop);
        a.pipe(b).pipe(a);
      }
    });
  });
  return ws;
}
module.exports = { attach };
