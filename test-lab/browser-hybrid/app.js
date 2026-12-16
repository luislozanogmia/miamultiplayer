// Only reversible native control state can be shown before the remote page responds.
const targetSelector =
  'button,a[href],summary,label,input,select,[role=button],[role=tab],[role=menuitem],[role=link],[role=checkbox],[role=switch]';
const groups = new Map(),
  inflight = new Map(),
  hold = new Map();
let press = null,
  clickSeq = 0;
const clickStats = { ackMs: [], sent: 0, confirmed: 0, rejected: 0, rollbacks: 0, timeouts: 0 };
window.clickStats = () => ({ ...clickStats, pending: inflight.size });
function resetClicks() {
  for (const v of inflight.values()) clearTimeout(v.timer);
  groups.clear();
  inflight.clear();
  hold.clear();
  press = null;
}
function installClicks(d, id, editable) {
  const style = d.createElement('style');
  style.textContent =
    '[data-mia-press]{outline:2px solid currentColor!important;outline-offset:2px!important;filter:brightness(.90)!important}';
  d.head.appendChild(style);
  d.addEventListener(
    'pointerdown',
    (e) => {
      if (!e.isTrusted || e.button !== 0 || !e.isPrimary || editable(e.target)) return;
      const n = e.target.closest(targetSelector) || e.target;
      if (n.matches(':disabled,[aria-disabled=true]')) return;
      press = { n, id: id(n), x: e.clientX, y: e.clientY };
      if (n.matches(targetSelector)) {
        n.setAttribute('data-mia-press', '');
        const clear = () => n.removeAttribute('data-mia-press');
        const release = () => {
          setTimeout(clear, 65);
        };
        d.addEventListener('pointerup', release, { once: true, capture: true });
        setTimeout(clear, 900);
      }
    },
    true,
  );
  d.addEventListener(
    'pointercancel',
    () => {
      press?.n.removeAttribute('data-mia-press');
      press = null;
    },
    true,
  );
  d.addEventListener(
    'keydown',
    () => {
      press = null;
    },
    true,
  );
}
function dispatchClick(e, id) {
  const n = e.target.closest(targetSelector) || e.target;
  const down = press;
  press = null;
  if (n.matches(':disabled,[aria-disabled=true]') || !connected || (e.detail && down && down.n !== n)) {
    e.preventDefault();
    return;
  }
  const control = n.tagName === 'LABEL' ? n.control : n.tagName === 'SUMMARY' ? n.closest('details') : n;
  const check = control?.matches('input[type=checkbox],input[type=radio]'),
    detail = control?.tagName === 'DETAILS';
  const allowed = (check || detail) && !control.disabled;
  if (!allowed || n.tagName === 'LABEL') e.preventDefault();
  if (id(n) < 1 || !n.isConnected) return;
  const seq = ++clickSeq;
  const box = n.getBoundingClientRect();
  const coords = e.detail
    ? { x: e.clientX, y: e.clientY }
    : { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  const list = allowed ? [control] : [];
  if (check && control.type === 'radio' && control.name) {
    for (const el of control.ownerDocument.querySelectorAll('input[type=radio]'))
      if (el !== control && el.form === control.form && el.name === control.name) list.push(el);
  }
  const nodes = list.map((el) => ({
    id: id(el),
    el,
    prop: detail ? 'open' : 'checked',
    before: el === n && check ? !el.checked : el[detail ? 'open' : 'checked'],
  }));
  if (n.tagName === 'LABEL' && allowed) control.checked = control.type === 'radio' || !control.checked;
  for (const item of nodes) groups.set(item.id, seq);
  const timer = setTimeout(() => {
    if (inflight.has(seq)) {
      clickStats.timeouts++;
      clickAck({ seq, version, error: 'timeout' });
      show('Connection slow · check page');
    }
  }, 3000);
  inflight.set(seq, { nodes, timer, start: performance.now() });
  clickStats.sent++;
  const link = n.matches('a[href]') ? n.getAttribute('href') : undefined;
  send({ kind: 'activate', seq, id: id(n), link, ...coords, controls: nodes.map((x) => x.id) });
}
function skipEcho(data) {
  const skip = (k) => groups.has(k) || hold.get(k) > performance.now();
  if (data.source === 5) return skip(data.id);
  if (data.source === 0)
    for (const a of data.attributes || []) if (skip(a.id) && a.attributes) delete a.attributes.open;
  return false;
}
function clickAck(m) {
  if (m.version !== version) return;
  const p = inflight.get(m.seq);
  if (!p) return;
  clearTimeout(p.timer);
  inflight.delete(m.seq);
  if (m.error) {
    clickStats.rejected++;
    show('Page changed · check target');
  } else {
    clickStats.confirmed++;
    clickStats.ackMs.push(performance.now() - p.start);
  }
  for (const item of p.nodes) {
    if (groups.get(item.id) !== m.seq) continue;
    groups.delete(item.id);
    hold.set(item.id, performance.now() + 80);
    const value = m.values?.[item.id] ?? item.before;
    if (item.el.isConnected && item.el[item.prop] !== value) {
      item.el[item.prop] = value;
      clickStats.rollbacks++;
    }
  }
}

const $ = (id) => document.getElementById(id),
  stage = $('stage'),
  root = $('root'),
  status = $('status'),
  url = $('url');
let socket,
  player,
  version = 0,
  clock = 0,
  pixels = null,
  connected = false,
  doc;
const pending = new Map(),
  known = new WeakMap(),
  local = new Map(),
  scrolling = new Map();
const metrics = { acks: 0, corrections: 0, errors: 0, version: 0 };
window.miaFeedback = () => ({ ...metrics, pending: pending.size + scrolling.size });
function show(txt) {
  if (status.textContent !== txt) status.textContent = txt;
}
let slow;
function state() {
  if (gallery && connected && !pixels) {
    show('Chromium · Photo');
    return;
  }
  if (!connected || (!pending.size && !scrolling.size)) {
    clearTimeout(slow);
    slow = null;
    show(connected ? 'Hybrid · Local' : 'Disconnected');
    return;
  }
  if (!slow)
    slow = setTimeout(() => {
      show('Syncing…');
    }, 650);
}
function send(m) {
  if (!connected || socket.readyState !== 1) return false;
  if (m.kind !== 'practice' && m.kind !== 'size' && (stage.hidden || version !== serverVersion)) return false;
  socket.send(JSON.stringify({ ...m, version }));
  return true;
}
function request(m) {
  const seq = ++clock;
  if (!send({ ...m, seq })) return;
  pending.set(m.id, { seq, kind: m.kind });
  state();
}
function ack(m) {
  if (m.version !== version) return;
  const p = pending.get(m.id);
  if (!p || p.seq !== m.seq) return;
  pending.delete(m.id);
  metrics.acks++;
  if (m.error) {
    metrics.errors++;
    local.delete(m.id);
    clearTimeout(slow);
    slow = null;
    const n = player.getMirror().getNode(m.id);
    if (n && m.value !== undefined) {
      n.value = m.value;
      known.set(n, m.value);
    }
    show('Edit not synced · use pixel view');
    return;
  }
  const n = player.getMirror().getNode(m.id);
  if (!n) {
    state();
    return;
  }
  if (p.kind === 'scroll') {
    const obj = n === doc ? doc.scrollingElement : n;
    if (!scrolling.has(m.id) && (Math.abs(obj.scrollTop - m.y) > 1 || Math.abs(obj.scrollLeft - m.x) > 1)) {
      metrics.corrections++;
      obj.scrollTo({ left: m.x, top: m.y, behavior: 'instant' });
    }
  } else if (m.value !== undefined && n.value !== m.value) {
    metrics.corrections++;
    n.value = m.value;
    known.set(n, m.value);
    n.setSelectionRange(m.start, m.end);
  }
  // Keep delayed echoes out of the local keyboard and compositor.
  local.set(m.id, { until: performance.now() + 350, kind: p.kind });
  state();
}
function attach() {
  const frame = player.iframe,
    d = frame.contentDocument;
  if (!d || doc === d || !d.body) return;
  frame.style.willChange = 'transform';
  doc = d;
  player.enableInteract();
  watchImages(d);
  const id = (n) => player.getMirror().getId(n);
  const editable = (n) =>
    n?.matches?.(
      'input:not([type]),input[type=text i],input[type=search i],input[type=tel i],input[type=url i],textarea',
    ) &&
    !n.disabled &&
    !n.readOnly &&
    !/password|cc-|one-time-code/i.test(n.autocomplete);
  const opt = { capture: true };
  // An older snapshot can fire trusted scroll events while a new tab opens.
  // Only relay after local intent, never from passive replay or restoration.
  const intent = new Map();
  const touch = (e) => {
    let n = e.target;
    while (n && n !== d) {
      if (n.nodeType === 1 && (n.scrollHeight > n.clientHeight || n.scrollWidth > n.clientWidth))
        intent.set(id(n), performance.now());
      n = n.parentNode;
    }
    intent.set(id(d), performance.now());
  };
  for (const name of ['wheel', 'pointerdown', 'touchmove', 'keydown'])
    d.addEventListener(name, touch, { capture: true, passive: true });
  d.addEventListener(
    'focusin',
    (e) => {
      const n = e.target;
      if (!editable(n)) return;
      known.set(n, n.value);
      request({ kind: 'focus', id: id(n) });
    },
    opt,
  );
  d.addEventListener(
    'beforeinput',
    (e) => {
      const n = e.target;
      if (
        !editable(n) ||
        !connected ||
        n.value.length > 12000 ||
        (e.data?.length || 0) + n.value.length > 12000
      ) {
        e.preventDefault();
        show('Use pixel view');
        return;
      }
      known.set(n, n.value);
    },
    opt,
  );
  function sync(n) {
    const before = known.get(n),
      value = n.value;
    if (typeof before !== 'string' || before === value) return;
    let start = 0,
      end = before.length,
      tail = value.length;
    while (start < end && start < tail && before[start] === value[start]) start++;
    while (end > start && tail > start && before[end - 1] === value[tail - 1]) {
      end--;
      tail--;
    }
    known.set(n, value);
    // Keep the selection on UTF-16 character boundaries when replacing emoji.
    if (start && /[\uD800-\uDBFF]/.test(before[start - 1])) start--;
    if (end < before.length && /[\uDC00-\uDFFF]/.test(before[end])) {
      end++;
      tail++;
    }
    request({ kind: 'edit', id: id(n), before, start, end, text: value.slice(start, tail) });
  }
  d.addEventListener(
    'input',
    (e) => {
      if (e.isTrusted && !e.isComposing && editable(e.target)) sync(e.target);
    },
    opt,
  );
  d.addEventListener(
    'compositionend',
    (e) => {
      if (editable(e.target)) sync(e.target);
    },
    opt,
  );
  installClicks(d, id, editable);
  d.addEventListener(
    'click',
    (e) => {
      if (!e.isTrusted || editable(e.target)) return;
      if (
        e.target.closest?.(
          'input[type=password],input[type=email],input[type=number],input[autocomplete*=password],input[autocomplete^=cc-],[contenteditable=true],[contenteditable=plaintext-only]',
        )
      ) {
        e.preventDefault();
        show('Use pixel view for this field');
        return;
      }
      dispatchClick(e, id);
    },
    opt,
  );
  d.addEventListener(
    'keydown',
    (e) => {
      if (e.isComposing) return;
      if ((e.key === 'Enter' && e.target.tagName !== 'TEXTAREA') || e.key === 'Escape') {
        e.preventDefault();
        send({ kind: 'key', key: e.key });
      }
    },
    opt,
  );
  d.addEventListener(
    'scroll',
    (e) => {
      if (!connected || pixels || !e.isTrusted || doc !== d) return;
      const n = e.target,
        el = n === d ? d.scrollingElement : n,
        k = id(n);
      if (k <= 0 || editable(el) || !intent.has(k) || performance.now() - intent.get(k) > 1800) return;
      const record = { kind: 'scroll', id: k, x: el.scrollLeft, y: el.scrollTop };
      if (scrolling.has(k)) {
        scrolling.set(k, record);
        return;
      }
      scrolling.set(k, record);
      requestAnimationFrame(() => {
        if (doc !== d) return;
        const m = scrolling.get(k);
        scrolling.delete(k);
        if (m && !stage.hidden) request(m);
      });
    },
    { capture: true, passive: true },
  );
  state();
}
function events(m) {
  if (pixels) return;
  if (m.version < serverVersion) return;
  if (m.fresh) {
    rendered = 0;
    stage.hidden = true;
    stopImages();
    resetClicks();
    version = m.version;
    metrics.version = version;
    pending.clear();
    local.clear();
    scrolling.clear();
    doc = null;
    player?.destroy();
    root.replaceChildren();
    player = new rrweb.Replayer([], {
      root,
      liveMode: true,
      mouseTail: false,
      triggerFocus: false,
      showWarning: false,
      showDebug: false,
      UNSAFE_replayCanvas: false,
      pauseAnimation: false,
    });
    const source = player;
    const initialOffset = m.events.find((e) => e.type === 2)?.data.initialOffset;
    player.on('fullsnapshot-rebuilded', () => {
      if (source !== player || m.version !== version) return;
      doc = null;
      attach();
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (source === player && doc?.body && version === m.version && version >= serverVersion) {
            reveal(version);
            // rrweb rebuilt this document under display:none. Restore after layout,
            // before the first visible paint and before accepting wheel input.
            if (initialOffset && !stage.hidden) {
              doc.defaultView.scrollTo({
                left: initialOffset.left,
                top: initialOffset.top,
                behavior: 'instant',
              });
            }
          }
        }),
      );
    });
    player.startLive(Date.now() - 50);
  }
  if (!player || version !== m.version) return;
  for (const [k, v] of local) if (v.until < performance.now()) local.delete(k);
  for (const item of m.events) {
    const data = item.data;
    if (item.type === 3) {
      const id = data.id;
      if (skipEcho(data)) continue;
      if (
        [3, 5].includes(data.source) &&
        (pending.has(id) || scrolling.has(id) || local.get(id)?.until > performance.now())
      )
        continue;
      if ([1, 2, 6, 12].includes(data.source)) continue;
    }
    item.timestamp = Date.now();
    if (item.type === 3 && [0, 5].includes(data.source) && typeof player.getCastFn === 'function' && doc)
      player.getCastFn(item)();
    else player.addEvent(item);
  }
  requestAnimationFrame(() => {
    if (player && m.version === version && !doc) attach();
  });
}
const size = () => send({ kind: 'size', w: stage.clientWidth, h: stage.clientHeight });
// The outer viewer cannot replay MediaViewer's image loader. Let the original
// Chromium surface handle the gallery, including zoom and keyboard input.
let gallery = false,
  stopImages = () => {};
function watchImages(d) {
  stopImages();
  const view = d.defaultView;
  let closed = false;
  const tried = new WeakMap();
  const eligible = (img) =>
    img?.tagName === 'IMG' && img.matches('.mw-file-element, .mw-parser-output img, .mw-mmv-image img');
  function repair(img) {
    if (closed || !eligible(img) || !img.complete || img.naturalWidth || !img.isConnected) return;
    const src = img.getAttribute('src');
    if (!src) return;
    let url;
    try {
      url = new URL(src, 'https://en.wikipedia.org/');
    } catch {
      return;
    }
    if (url.protocol !== 'https:' || !['thumb.wikimedia.org', 'upload.wikimedia.org'].includes(url.hostname))
      return;
    const key = url.href;
    const attempt = tried.get(img);
    if (attempt?.key === key && attempt.final) return;
    // A high-density display may select a broken srcset candidate even though
    // the standard thumbnail is available. Retry the page's own fallback once.
    const fallback = img.hasAttribute('srcset') && img.currentSrc !== key;
    img.removeAttribute('srcset');
    img.removeAttribute('sizes');
    if (!fallback && url.hostname === 'thumb.wikimedia.org') url.hostname = 'upload.wikimedia.org';
    tried.set(img, { key: url.href, final: !fallback || url.hostname !== 'thumb.wikimedia.org' });
    img.loading = 'eager';
    img.src = url.href;
  }
  const failed = (e) => repair(e.target);
  const nearby = new view.IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        nearby.unobserve(entry.target);
        entry.target.loading = 'eager';
        repair(entry.target);
      }
    },
    { rootMargin: '400px' },
  );
  function track(n) {
    if (eligible(n)) nearby.observe(n);
    if (n.childElementCount)
      for (const img of n.querySelectorAll('img.mw-file-element,.mw-parser-output img')) nearby.observe(img);
  }
  function checkGallery() {
    const next = !!d.querySelector('.mw-mmv-wrapper');
    if (next === gallery) return;
    gallery = next;
    position();
    if (!pixels && connected) {
      if (next) show('Chromium · Photo');
      else state();
    }
  }
  const changes = new view.MutationObserver((records) => {
    if (closed || doc !== d) return;
    for (const record of records) for (const node of record.addedNodes) if (node.nodeType === 1) track(node);
    checkGallery();
  });
  changes.observe(d, { childList: true, subtree: true });
  d.addEventListener('error', failed, true);
  track(d);
  checkGallery();
  stopImages = () => {
    closed = true;
    changes.disconnect();
    nearby.disconnect();
    d.removeEventListener('error', failed, true);
    gallery = false;
    stopImages = () => {};
  };
}

function start() {
  socket = new WebSocket('ws://' + location.host + '/fast');
  socket.onopen = () => {
    connected = true;
    size();
    show('Loading…');
  };
  socket.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.kind === 'bounds') bounds(m);
    if (m.kind === 'events') events(m);
    if (m.kind === 'clickAck') clickAck(m);
    if (m.kind === 'ack') ack(m);
    if (m.kind === 'recover') {
      metrics.errors++;
      pending.clear();
      show('Check pixel view');
    }
  };
  socket.onclose = () => {
    connected = false;
    state();
    root.inert = true;
    stage.hidden = true;
  };
}
import { connect } from '/pixels.js';
let rect = null,
  serverVersion = 0,
  rendered = 0;
// Only the local viewer sleeps. Remote tabs and bot jobs stay alive.
if (document.hidden)
  await new Promise((resolve) => {
    function visible() {
      if (document.hidden) return;
      document.removeEventListener('visibilitychange', visible);
      resolve();
    }
    document.addEventListener('visibilitychange', visible);
  });
let suspended = false,
  resuming = false;
function suspendViewer() {
  if (suspended || resuming) return;
  suspended = true;
  stage.hidden = true;
  root.inert = true;
  socket?.close(1000, 'Viewer hidden');
  rfb.disconnect();
  show('Paused');
}
function restoreViewer() {
  if (!suspended || resuming || document.hidden) return;
  resuming = true;
  // Rebuild both channels from a fresh snapshot of the current VM desktop.
  location.reload();
}
document.addEventListener('visibilitychange', () => (document.hidden ? suspendViewer() : restoreViewer()));
window.addEventListener('pagehide', suspendViewer);
window.addEventListener('pageshow', restoreViewer);
const rfb = connect($('pixel'));
rfb.forwardWheel = (e, canvas) => {
  const box = rfb.wheelBox;
  if (!box || !stage.hidden || !connected || socket.readyState !== 1) return false;
  const c = canvas.getBoundingClientRect();
  const x = Math.floor(((e.clientX - c.left) * canvas.width) / c.width - box.x);
  const y = Math.floor(((e.clientY - c.top) * canvas.height) / c.height - box.y);
  if (x < 0 || y < 0 || x >= box.w || y >= box.h) return false;
  socket.send(
    JSON.stringify({ kind: 'nativeWheel', version: serverVersion, x, y, dx: e.deltaX, dy: e.deltaY }),
  );
  return true;
};
function position() {
  const c = $('pixel').querySelector('canvas')?.getBoundingClientRect();
  if (gallery || !rect || !c?.width || !connected || pixels || !rendered || serverVersion !== rendered) {
    stage.hidden = true;
    return;
  }
  const sx = c.width / 1600,
    sy = c.height / 1000;
  Object.assign(stage.style, {
    width: rect.w + 'px',
    height: rect.h + 'px',
    left: c.left + rect.x * sx + 'px',
    top: c.top + rect.y * sy + 'px',
    transform: 'scale(' + sx + ',' + sy + ')',
  });
  stage.hidden = false;
}
function bounds(m) {
  if (m.version < serverVersion) return;
  if (m.version > version) {
    rendered = 0;
    resetClicks();
    pending.clear();
    local.clear();
    scrolling.clear();
  }
  rect = m.box;
  rfb.wheelBox = m.wheel;
  serverVersion = m.version;
  position();
  if (!rect)
    show(
      m.reason === 'animation'
        ? 'Live · Lossless'
        : m.reason === 'native'
          ? 'Chromium view'
          : m.reason === 'loading'
            ? 'Loading…'
            : 'Mia desktop',
    );
  else if (!pixels) state();
}
function reveal(v) {
  rendered = v;
  position();
}
const resize = new ResizeObserver(position);
resize.observe($('pixel'));
resize.observe($('pixel').querySelector('canvas'));
rfb.addEventListener('connect', position);
rfb.addEventListener('disconnect', () => {
  stage.hidden = true;
  show('Disconnected · reload to reconnect');
  socket?.close();
});
// VM-only mode never subscribes to the DOM channel, including after navigation.
const vmOnly = location.hash === '#vm';
window.addEventListener('hashchange', () => {
  if (vmOnly !== (location.hash === '#vm')) location.reload();
});
$('mode').textContent = vmOnly ? 'Use hybrid' : 'Use VM only';
$('mode').onclick = () => {
  const dest = new URL(location.href);
  dest.hash = vmOnly ? '' : 'vm';
  history.replaceState(null, '', dest.href);
  location.reload();
};
if (vmOnly) {
  pixels = true;
  for (const id of ['practice', 'labs', 'multi']) $(id).hidden = true;
  rfb.addEventListener('connect', () => show('VM only · Pixels'));
} else {
  for (const site of ['labs', 'multi']) $(site).onclick = () => send({ kind: 'practice', site });
  $('practice').onclick = () => send({ kind: 'practice' });
  start();
}
