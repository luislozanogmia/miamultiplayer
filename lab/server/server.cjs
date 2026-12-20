#!/usr/bin/env node
'use strict';
const http = require('node:http');
const { randomBytes, timingSafeEqual } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { Lab } = require('../runner/runner.cjs');
const ROOT = path.resolve(__dirname, '../..');
const STATIC = new Map([
  ['/', 'index.html'],
  ['/index.html', 'index.html'],
  ['/lab.js', 'lab.js'],
  ['/lab.css', 'lab.css'],
  ['/lanes.html', 'lanes.html'],
  ['/lanes.css', 'lanes.css'],
  ['/lanes.js', 'lanes.js'],
  ['/evidence.js', 'evidence.js'],
]);
const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self' http://127.0.0.1:* http://localhost:* ws://127.0.0.1:* ws://localhost:*; frame-src 'self' http://127.0.0.1:* http://localhost:*; frame-ancestors 'self'; object-src 'none'; base-uri 'none'; form-action 'none'";
function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}
function configuredJSON(file) {
  if (!file) throw Object.assign(new Error('No local evidence file configured.'), { statusCode: 404 });
  try {
    if (fs.statSync(file).size > 16 * 1024 * 1024)
      throw Object.assign(new Error('Evidence file exceeds 16 MiB.'), { statusCode: 413 });
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT')
      throw Object.assign(new Error('No local evidence captured yet.'), { statusCode: 404 });
    throw error;
  }
}
function createServer(options = {}) {
  const root = options.root || ROOT;
  const lab = options.lab || new Lab({ ...options, root });
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from('Bearer ' + token);
  const server = http.createServer(async (req, res) => {
    res.setHeader('Content-Security-Policy', CSP);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cache-Control', 'no-store');
    try {
      // Host and Origin checks reject DNS rebinding and cross-site execution.
      const authority = new URL('http://' + req.headers.host);
      const port = String(server.address().port);
      if (
        !['127.0.0.1', 'localhost'].includes(authority.hostname) ||
        authority.port !== port ||
        authority.username ||
        authority.password
      )
        return json(res, 403, { error: 'Loopback host required.' });
      if (req.headers.origin && req.headers.origin !== authority.origin)
        return json(res, 403, { error: 'Same-origin requests required.' });
      const landing = req.method === 'GET' && req.url === '/' && req.headers['sec-fetch-mode'] === 'navigate';
      if (!landing && ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']))
        return json(res, 403, { error: 'Same-origin requests required.' });
      const url = new URL(req.url, authority);
      if (url.pathname.startsWith('/api/')) {
        const supplied = Buffer.from(req.headers.authorization || '');
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
          return json(res, 401, { error: 'Open the private launch link from npm run lab.' });
      }
      if (req.method === 'GET' && url.pathname === '/api/lab/state') return json(res, 200, lab.state());
      if (req.method === 'GET' && url.pathname === '/api/lab/frames') {
        const trace = configuredJSON(
          process.env.MIA_LAB_FRAMES || path.join(root, 'lab/suites/browser/frames/trace.json'),
        );
        const { compare } = require(path.join(root, 'lab/suites/browser/frames/compare.cjs'));
        return json(res, 200, compare(trace));
      }
      if (req.method === 'GET' && url.pathname === '/api/lab/panes') {
        const rows = configuredJSON(process.env.MIA_LAB_PANES);
        if (!Array.isArray(rows)) return json(res, 422, { error: 'Pane evidence must be a JSON array.' });
        return json(res, 200, rows);
      }
      if (req.method === 'GET' && /^\/api\/lab\/runs\/[a-f0-9-]+$/.test(url.pathname)) {
        const run = lab.runs().find((r) => r.id === url.pathname.split('/').at(-1));
        if (!run) return json(res, 404, { error: 'Run not found.' });
        const { processId, ...result } = run;
        return json(res, 200, result);
      }
      if (req.method === 'POST' && url.pathname === '/api/lab/run') {
        if (req.headers['content-type']?.split(';')[0] !== 'application/json')
          return json(res, 415, { error: 'application/json required.' });
        let body = '';
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 16384) return json(res, 413, { error: 'Request exceeds 16 KiB.' });
          body += chunk;
        }
        let input;
        try {
          input = JSON.parse(body);
        } catch {
          return json(res, 400, { error: 'Invalid JSON.' });
        }
        if (
          !input ||
          typeof input !== 'object' ||
          Array.isArray(input) ||
          Object.keys(input).some((k) => k !== 'suiteIds')
        )
          return json(res, 400, { error: 'Expected only suiteIds.' });
        return json(res, 202, { runs: lab.enqueue(input.suiteIds) });
      }
      if (req.method === 'GET' && STATIC.has(url.pathname)) {
        const file = path.join(root, 'lab/dashboard', STATIC.get(url.pathname));
        if (!fs.existsSync(file) || fs.realpathSync(file) !== file)
          return json(res, 404, { error: 'Asset not found.' });
        const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[
          path.extname(file)
        ];
        res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' });
        return fs.createReadStream(file).pipe(res);
      }
      return json(res, 404, { error: 'Not found.' });
    } catch (error) {
      json(res, error.statusCode || 500, {
        error: error.statusCode ? error.message : 'Local lab operation failed.',
      });
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  return { server, lab, token };
}
// The file path is safe to print. The capability never enters argv, stdout or HTTP URLs.
function launchFile(port, token) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-lab-launch-'));
  const file = path.join(dir, 'open.html');
  const url = 'http://127.0.0.1:' + port + '/#access=' + token;
  fs.writeFileSync(file, '<meta name="referrer" content="no-referrer"><meta http-equiv="refresh" content="0;url=' +
    url + '"><a href="' + url + '">Open Mia Lab</a>', { flag: 'wx', mode: 0o600 });
  return { file, remove: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
async function main() {
  const port = Number(process.env.MIA_LAB_PORT || 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('MIA_LAB_PORT must be a valid TCP port.');
  const { server, token } = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const launch = launchFile(port, token);
  process.once('exit', launch.remove);
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => process.exit(0));
  console.log('Open Mia Lab with ' + pathToFileURL(launch.file).href);
}
module.exports = { createServer, launchFile, main, CSP };
if (require.main === module)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
