'use strict';

const fs = require('node:fs'),
  net = require('node:net'),
  http = require('node:http'),
  path = require('node:path');
const { WebSocketServer, createWebSocketStream } = require('ws');
const t = process.env.RUNTIME_DIRECTORY;
const ip = '127.0.0.1',
  host = ip + ':16914',
  origin = 'http://' + host;
const vendor = path.resolve(__dirname, '../../frontend/vendor/rrweb') + '/';
const allow = (q) => q.headers.host === host && q.socket.remoteAddress === ip;
const routes = new Map([
  ['/', 'index.html'],
  ['/app.js', 'app.js'],
  ['/pixels.js', t + '/pixels.js'],
  ['/rr.js', vendor + 'rrweb.umd.min.js'],
  ['/rr.css', vendor + 'rrweb.min.css'],
]);
const server = http.createServer((q, res) => {
  if (!allow(q) || q.method !== 'GET') return res.writeHead(403).end();
  const file = routes.get(q.url);
  if (!file) return res.writeHead(404).end();
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; script-src 'self'; connect-src ws://" +
      host +
      "; img-src data: blob: https:; style-src 'unsafe-inline' 'self' https:; font-src data: https:; frame-src 'self' about:; form-action 'none'",
  );
  res
    .writeHead(200, {
      'Content-Type': file.endsWith('.js')
        ? 'text/javascript'
        : file.endsWith('.css')
          ? 'text/css'
          : 'text/html; charset=utf-8',
    })
    .end(fs.readFileSync(path.resolve(file === 'pixels.js' ? t : __dirname, file)));
});

const ws = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: { threshold: 2048 } });
let w,
  browser,
  owner,
  epoch = 0;
const active = () => browser.visiblePage()?.webContents;
function isolated(wc, fn, m) {
  return wc.executeJavaScriptInIsolatedWorld(
    1201,
    [{ code: '(' + fn.toString() + ')(' + JSON.stringify(m) + ')' }],
    true,
  );
}
function field(m) {
  const mirror = globalThis.rrweb?.record?.mirror;
  const n = mirror?.getNode(m.id);
  if (!n || !n.isConnected) return { error: 'missing' };
  if (m.kind === 'scroll') {
    const target = n === document ? document.scrollingElement : n;
    if (!target?.scrollTo) return { error: 'scroll' };
    target.scrollTo({ left: m.x, top: m.y, behavior: 'instant' });
    return { x: target.scrollLeft, y: target.scrollTop };
  }
  if (
    !n.matches?.(
      'textarea,input[type="text" i],input:not([type]),input[type="search" i],input[type="url" i],input[type="tel" i]',
    ) ||
    n.readOnly ||
    n.disabled ||
    n.autocomplete?.match(/password|cc-|one-time-code/i)
  )
    return { error: 'unsupported' };
  if (m.kind === 'focus') {
    n.focus({ preventScroll: true });
  }
  if (document.activeElement !== n) return { error: 'focus' };
  if (m.kind === 'edit') {
    if (n.value !== m.before) return { error: 'changed', value: n.value };
    n.setSelectionRange(m.start, m.end);
  }
  return { value: n.value, start: n.selectionStart, end: n.selectionEnd };
}
function isMotionPage(url) {
  const u = new URL(url);
  return (
    u.protocol === 'https:' &&
    /^(www\.)?(mia-labs|miamultiplayer)\.com$/.test(u.hostname) &&
    u.pathname === '/'
  );
}
function serve(s) {
  if (owner) owner.close(1000, 'Another viewer took control');
  owner = s;
  let lastActivation = 0,
    after = 0,
    live = true,
    ready = false,
    queue = Promise.resolve(),
    seen = null,
    version = ++epoch;
  const send = (msg) => {
    if (live && s.readyState === 1 && s === owner) s.send(JSON.stringify(msg));
  };
  s.on('error', () => s.terminate());
  s.on('close', () => {
    live = false;
    if (owner === s) owner = null;
  });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  // A visible overlay must belong to this document and this exact tab.
  let generation = 0,
    watched = null,
    address = '',
    previous = '',
    readyGeneration = -1;
  let nativeOnly = false,
    checking = false,
    checkedAt = 0;
  function invalidate() {
    generation++;
    version = ++epoch;
    seen = null;
    after = 0;
    readyGeneration = -1;
    nativeOnly = false;
    checkedAt = 0;
    previous = '';
    send({ kind: 'bounds', box: null, version, reason: 'loading' });
  }
  function navigation(event, url, sameDocument, mainFrame) {
    if (mainFrame !== false && !sameDocument) invalidate();
  }
  function observe() {
    const wc = active(),
      url = wc?.getURL() || '';
    if (watched !== wc || address !== url) {
      if (watched !== wc) {
        watched?.removeListener('did-start-navigation', navigation);
        watched = wc;
        watched?.on('did-start-navigation', navigation);
      }
      address = url;
      invalidate();
    }
    return wc;
  }
  function bounds() {
    if (!live || s !== owner || w.isDestroyed()) return;
    const wc = observe(),
      page = browser.visiblePage();
    const visible =
      wc && page && w.isVisible() && !w.isMinimized() && w.isFocused() && !wc.isLoadingMainFrame();
    const b = visible && readyGeneration === generation && !nativeOnly ? page.getBounds() : null;
    const pos = w.getContentBounds();
    const box = b ? { x: pos.x + b.x, y: pos.y + b.y, w: b.width, h: b.height } : null;
    const reason = nativeOnly
      ? isMotionPage(address)
        ? 'animation'
        : 'native'
      : wc && !box
        ? 'loading'
        : 'desktop';
    const surface = visible && nativeOnly ? page.getBounds() : null;
    const wheel = surface
      ? { x: pos.x + surface.x, y: pos.y + surface.y, w: surface.width, h: surface.height }
      : null;
    const key = JSON.stringify([box, version, reason, wheel]);
    if (key !== previous) {
      send({ kind: 'bounds', box, version, reason, wheel });
      previous = key;
    }
  }
  const timer = setInterval(bounds, 25);
  s.once('close', () => {
    clearInterval(timer);
    watched?.removeListener('did-start-navigation', navigation);
  });
  // Third-party identity controls live in a separate frame. Keep that flow in Chromium.
  async function needsNative(wc) {
    const u = new URL(wc.getURL());
    if (isMotionPage(u)) return true;
    if (
      /(^|\.)linkedin\.com$/i.test(u.hostname) &&
      /^\/(?:$|login|signup|authwall|uas\/|checkpoint\/)/i.test(u.pathname)
    )
      return true;
    if (u.hostname === 'accounts.google.com') return true;
    return isolated(
      wc,
      () => {
        const visible = (n) => n.getClientRects().length && n.offsetWidth > 1 && n.offsetHeight > 1;
        return Array.from(document.querySelectorAll('input[type=password],iframe')).some((n) => {
          if (!visible(n)) return false;
          if (n.tagName === 'INPUT') return true;
          return /accounts\.google\.com|signin|sign.in|oauth|login|appleid\.apple\.com|captcha/i.test(
            n.src + ' ' + n.title + ' ' + n.name,
          );
        });
      },
      {},
    );
  }
  async function pump() {
    while (live && s === owner) {
      try {
        if (!ready || s.bufferedAmount > 1500000) {
          await wait(50);
          continue;
        }
        const wc = observe(),
          g = generation;
        if (!wc || wc.isLoadingMainFrame() || nativeOnly) {
          await wait(60);
          continue;
        }
        if (!checkedAt || performance.now() - checkedAt > 250) {
          const direct = await needsNative(wc);
          if (!live || s !== owner || wc !== observe() || g !== generation) continue;
          checkedAt = performance.now();
          if (direct) {
            nativeOnly = true;
            readyGeneration = -1;
            bounds();
            continue;
          }
        }
        if (wc !== seen) {
          seen = wc;
          after = 0;
          await isolated(
            wc,
            () => {
              if (window.__miaMirror) rrweb.record.takeFullSnapshot();
            },
            {},
          ).catch(() => {});
        }
        const next = await browser.viewer('mirror', { after });
        if (!live || s !== owner || wc !== observe() || g !== generation || wc.isLoadingMainFrame()) continue;
        after = next.seq;
        if (!next.events?.length) continue;
        const snapshot = next.events.findLastIndex((e) => e.type === 2);
        const fresh = snapshot !== -1;
        if (!fresh && (next.reset || readyGeneration !== g)) {
          seen = null;
          await wait(45);
          continue;
        }
        if (fresh) {
          if (await needsNative(wc)) {
            if (g === generation) {
              nativeOnly = true;
              bounds();
            }
            continue;
          }
          if (wc !== observe() || g !== generation || wc.isLoadingMainFrame()) continue;
          version = ++epoch;
          readyGeneration = g;
        }
        const start = fresh ? Math.max(0, snapshot - (next.events[snapshot - 1]?.type === 4 ? 1 : 0)) : 0;
        send({ kind: 'events', version, events: next.events.slice(start), fresh });
        bounds();
      } catch (e) {
        await wait(150);
      }
    }
  }
  async function processAction(m) {
    if (!live || s !== owner) return;
    if (m.kind === 'nativeWheel') {
      const wc = observe(),
        page = browser.visiblePage();
      if (
        !nativeOnly ||
        m.version !== version ||
        !page ||
        !wc ||
        wc.isLoadingMainFrame() ||
        !w.isFocused() ||
        w.isMinimized()
      )
        return;
      const { x, y, dx, dy } = m,
        { width, height } = page.getBounds();
      if (
        ![x, y, dx, dy].every(Number.isFinite) ||
        x < 0 ||
        y < 0 ||
        x >= width ||
        y >= height ||
        Math.abs(dx) > 4096 ||
        Math.abs(dy) > 4096
      )
        return;
      await browser.viewer('input', { type: 'wheel', x, y, dx, dy });
      return;
    }
    if (m.kind === 'size') {
      ready = true;
      return;
    }
    if (m.kind === 'practice' && process.env.HYBRID === 'preview') {
      const target =
        m.site === 'multi'
          ? 'https://miamultiplayer.com/'
          : m.site === 'labs'
            ? 'https://www.mia-labs.com/'
            : 'https://en.wikipedia.org/wiki/Main_Page';
      const current = browser.state().tabs.find((tab) => tab.url === target);
      const id = current ? current.id : browser.openLink(target);

      setTimeout(() => browser.viewer('select', { id }).catch(() => {}), 300);
      return;
    }
    const wc = active();
    if (
      !wc ||
      wc !== observe() ||
      nativeOnly ||
      readyGeneration !== generation ||
      wc !== seen ||
      m.version !== version ||
      wc.isLoadingMainFrame()
    ) {
      if (m.seq)
        send({
          kind: m.kind === 'activate' ? 'clickAck' : 'ack',
          version: m.version,
          id: m.id,
          seq: m.seq,
          error: 'stale',
        });
      return;
    }
    if (m.kind === 'activate') {
      const reply = (result) => send({ kind: 'clickAck', seq: m.seq, version: m.version, ...result });
      if (
        !Number.isSafeInteger(m.seq) ||
        m.seq <= lastActivation ||
        !Number.isSafeInteger(m.id) ||
        !Number.isFinite(m.x + m.y) ||
        !Array.isArray(m.controls) ||
        m.controls.length > 256
      )
        return reply({ error: 'invalid' });
      lastActivation = m.seq;
      const point = await isolated(
        wc,
        ({ id, x, y, seq, link }) => {
          const n = globalThis.rrweb?.record.mirror.getNode(id);
          if (!n?.isConnected || !n.matches || n.matches(':disabled,[aria-disabled=true]')) return false;
          const selector =
            'button,a[href],summary,label,input,select,[role=button],[role=tab],[role=menuitem],[role=link],[role=checkbox],[role=switch]';
          const hits = (a, b) => {
            const hit = document.elementFromPoint(a, b);
            return !!hit && n.contains(hit) && (hit.closest(selector) || hit) === n;
          };
          const anchor = n.matches('a[href]');
          if (anchor) {
            if (typeof link !== 'string') return false;
            const destination = new URL(n.getAttribute('href'), document.baseURI);
            if (new URL(link, document.baseURI).href !== destination.href) return false;
            if (!hits(x, y)) {
              if (!['https:', 'http:'].includes(destination.protocol) || n.hasAttribute('download'))
                return false;
              // Match the actual line boxes of the same anchor. A union rectangle can
              // include whitespace, nearby links and parts of other lines.
              const findPoint = () => {
                for (const box of n.getClientRects()) {
                  const l = Math.max(0, box.left),
                    r = Math.min(innerWidth, box.right);
                  const t = Math.max(0, box.top),
                    b = Math.min(innerHeight, box.bottom);
                  if (r <= l || b <= t) continue;
                  for (const fraction of [0.5, 0.25, 0.75]) {
                    const a = Math.floor(l + (r - l) * fraction),
                      v = Math.floor((t + b) / 2);
                    if (hits(a, v)) return [a, v];
                  }
                }
              };
              let pt = findPoint();
              const box = n.getBoundingClientRect();
              if (!pt && box.width && box.height && (box.top >= innerHeight || box.bottom <= 0)) {
                n.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
                pt = findPoint();
              }
              if (!pt) return false;
              [x, y] = pt;
            }
          } else if (link !== undefined || !hits(x, y)) return false;
          // Read the browser's actual default action after click listeners and cancellation.
          const mark = { seq, done: false };
          globalThis.__miaTap = mark;
          const received = (event) => {
            if (!event.isTrusted || !n.contains(event.target)) return;
            document.removeEventListener('click', received, true);
            setTimeout(() => {
              mark.done = true;
            }, 0);
          };
          document.addEventListener('click', received, true);
          setTimeout(() => document.removeEventListener('click', received, true), 450);
          return { x, y };
        },
        { id: m.id, seq: m.seq, link: m.link, x: Math.round(m.x), y: Math.round(m.y) },
      );
      if (!point || s !== owner || active() !== wc || wc.isLoadingMainFrame() || version !== m.version)
        return reply({ error: 'changed' });
      const wake = (globalThis.miaClickWake ??= {});
      wake.until = performance.now() + 60;
      wake.resume?.();
      await browser.viewer('input', { type: 'click', x: point.x, y: point.y });
      const result = await isolated(
        wc,
        async ({ ids, seq }) => {
          const mark = globalThis.__miaTap;
          const start = performance.now();
          while (mark?.seq === seq && !mark.done && performance.now() - start < 400)
            await new Promise((done) => setTimeout(done, 2));
          if (!mark?.done) return { error: 'unconfirmed' };
          const values = {};
          for (const id of ids) {
            const el = rrweb.record.mirror.getNode(id);
            if (el?.matches?.('details')) values[id] = el.open;
            else if (el?.matches?.('input[type=checkbox],input[type=radio]')) values[id] = el.checked;
          }
          return { values };
        },
        { ids: m.controls, seq: m.seq },
      );
      reply(result);
      return;
    }
    if (m.kind === 'key' && typeof m.key === 'string') {
      await browser.viewer('input', { type: 'key', key: m.key, modifiers: [] });
      return;
    }
    if (!Number.isSafeInteger(m.id) || m.id <= 0) return;
    if (m.kind === 'scroll' && Number.isFinite(m.x + m.y)) {
      const result = await isolated(wc, field, { id: m.id, kind: m.kind, x: m.x, y: m.y });
      send({ kind: 'ack', version, id: m.id, seq: m.seq, ...result });
      return;
    }
    if (m.kind === 'focus' || m.kind === 'edit') {
      if (
        m.kind === 'edit' &&
        (typeof m.before !== 'string' ||
          typeof m.text !== 'string' ||
          !Number.isInteger(m.start) ||
          !Number.isInteger(m.end) ||
          m.start < 0 ||
          m.end > m.before.length ||
          m.end < m.start)
      )
        return;
      let result = await isolated(wc, field, m);
      if (m.kind === 'edit' && !result.error && wc === active() && !wc.isLoadingMainFrame()) {
        if (m.text) await wc.insertText(m.text);
        else if (m.start !== m.end) await browser.viewer('input', { type: 'key', key: 'Backspace' });
        result = await isolated(wc, field, { id: m.id, kind: 'state' });
      }
      send({ kind: 'ack', version, id: m.id, seq: m.seq, ...result });
    }
  }
  s.on('message', (buf) => {
    let m;
    try {
      m = JSON.parse(buf);
    } catch {
      return;
    }
    if (m && typeof m === 'object')
      queue = queue.then(() => processAction(m)).catch(() => send({ kind: 'recover' }));
  });
  pump();
}
server.on('upgrade', (q, s, h) => {
  if (!allow(q) || q.headers.origin !== origin || !['/fast', '/pixels'].includes(q.url)) return s.destroy();
  ws.handleUpgrade(q, s, h, (sock) => {
    if (q.url === '/fast') return serve(sock);
    const a = createWebSocketStream(sock),
      b = net.connect(t + '/rfb.sock'),
      end = () => {
        a.destroy();
        b.destroy();
        sock.terminate();
      };
    for (const x of [a, b]) x.on('error', end).on('close', end);
    a.pipe(b).pipe(a);
  });
});

module.exports = (window, instance) => {
  w = window;
  browser = instance;
  server.listen(16914, ip, () => console.log('Lab viewer', origin));
  window.once('closed', () => {
    for (const client of ws.clients) client.terminate();
    server.close();
  });
};
