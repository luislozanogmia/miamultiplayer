'use strict';
const http = require('node:http'),
  net = require('node:net'),
  fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { WebSocketServer, createWebSocketStream } = require('ws');
const { MIA_FULL_BROWSER_DIR: dir, MIA_VIEWER_PEER: peer, MIA_VIEWER_PORT: port = '16893' } = process.env;
const status = JSON.parse(execFileSync('tailscale', ['status', '--json']));
const ip = status.Self.TailscaleIPs.find(net.isIPv4);
const host = ip + ':' + port;
if (!ip || !net.isIPv4(peer) || !/^\d{1,5}$/.test(port))
  throw Error('Specify one Tailscale viewer IPv4 address');
const device = [status.Self, ...Object.values(status.Peer)].find((p) => p.TailscaleIPs.includes(peer));
if (!device || device.UserID !== status.Self.UserID || !device.UserID)
  throw Error('Expected an owner device on this tailnet');
const ws = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 1048576 });
const inputs = new Set();
let wheel;
function notify() {
  for (const client of inputs) if (client.readyState === 1) client.send(wheel ? 'ready' : 'fallback');
}
const bridge = net.createServer((socket) => {
  if (wheel) wheel.destroy();
  wheel = socket;
  socket.on('error', () => socket.destroy());
  socket.on('close', () => {
    if (socket === wheel) {
      wheel = null;
      notify();
    }
  });
  notify();
});
const client = fs.readFileSync(dir + '/pixels.js');
const allowed = (req) => req.headers.host === host && req.socket.remoteAddress === peer;
const server = http.createServer((req, res) => {
  if (!allowed(req) || req.method !== 'GET') return res.writeHead(403).end();
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; connect-src ws://" +
      host +
      "; style-src 'unsafe-inline'; img-src data: blob:; frame-ancestors 'none'; base-uri 'none'",
  );
  if (req.url === '/pixels.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(client);
  if (req.url.split('?')[0] !== '/') return res.writeHead(404).end();
  res
    .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    .end(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mia Multiplayer</title><style>body{margin:0;background:#171717;color:white;height:100dvh;overflow:hidden}</style><body><script type="module" src="/pixels.js"></script></body>',
    );
});
server.on('upgrade', (req, s, h) => {
  if (!allowed(req) || req.headers.origin !== 'http://' + host || !['/rfb', '/wheel'].includes(req.url))
    return s.destroy();
  ws.handleUpgrade(req, s, h, (w) => {
    w.on('error', () => w.terminate());
    if (req.url === '/wheel') {
      inputs.add(w);
      notify();
      w.on('close', () => inputs.delete(w));
      w.on('message', (data, binary) => {
        if (binary || data.length > 512 || !wheel || wheel.writableLength > 65536) return;
        try {
          const { x, y, dx, dy } = JSON.parse(data);
          if ([x, y, dx, dy].every(Number.isFinite)) wheel.write(JSON.stringify({ x, y, dx, dy }) + '\n');
        } catch {}
      });
      return;
    }
    const a = createWebSocketStream(w),
      b = net.connect(dir + '/rfb.sock');
    const stop = () => {
      a.destroy();
      b.destroy();
      w.terminate();
    };
    for (const x of [a, b]) x.on('error', stop).on('close', stop);
    a.pipe(b).pipe(a);
  });
});
bridge.listen(dir + '/wheel.sock', () =>
  server.listen(Number(port), ip, () => console.log('Mia desktop at http://' + host + '/')),
);
