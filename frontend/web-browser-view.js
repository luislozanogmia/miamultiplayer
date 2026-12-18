(function () {
  'use strict';
  // Mia in a web page (no desktop shell): the browser panel shows the desktop
  // browser running beside the backend. The tab in front streams in as frames
  // and clicks, scrolling and typing go back as real input
  // (backend/browser-viewer.js). It answers the same calls as
  // native-browser.js, so the toolbar and address bar work unchanged.
  if (window.miaDesktop && window.miaDesktop.browser) return;
  var screen = document.getElementById('localBrowserScreen');
  var overlay = document.getElementById('localBrowserOverlay');
  var tabsRow = document.getElementById('localBrowserTabsRow');
  var urlInput = document.getElementById('localBrowserUrl');
  if (!screen || !overlay) return;

  var api = function (path, body) {
    return fetch(
      '/api/browser-view' + path,
      body
        ? {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(body),
          }
        : { credentials: 'include', headers: { Accept: 'application/json' } },
    ).then(function (res) {
      return res.json().then(function (data) {
        if (!res.ok) throw new Error((data && data.error) || 'Mia browser is not available.');
        return data;
      });
    });
  };

  var frame = null,
    state = { tabs: [], activeId: null },
    loopToken = 0;
  // This page's id, so the page is laid out at the size of the viewer in use.
  var client = Math.random().toString(36).slice(2, 12);
  var view = document.createElement('div');
  view.className = 'web-browser-view';
  view.tabIndex = 0;
  view.setAttribute('role', 'application');
  view.setAttribute('aria-label', 'Web page');
  var img = document.createElement('canvas');
  img.setAttribute('aria-label', 'Chromium browser pixels');
  var note = document.createElement('div');
  note.className = 'web-browser-view-note';
  note.textContent = 'Connecting to Mia’s browser…';
  view.append(img, note);
  screen.append(view);
  var strip = document.createElement('div');
  strip.className = 'web-browser-view-tabs';
  strip.setAttribute('role', 'tablist');
  if (tabsRow) tabsRow.insertBefore(strip, document.getElementById('localBrowserCloseBtn'));

  function active() {
    return (
      (state.tabs || []).filter(function (t) {
        return t.id === state.activeId;
      })[0] || null
    );
  }

  function renderTabs() {
    strip.replaceChildren();
    (state.tabs || []).forEach(function (t) {
      var tab = document.createElement('div');
      tab.className = 'web-browser-view-tab' + (t.id === state.activeId ? ' active' : '');
      tab.setAttribute('role', 'tab');
      tab.setAttribute('aria-selected', String(t.id === state.activeId));
      var label = document.createElement('button');
      label.type = 'button';
      label.textContent = t.title || t.url || 'New tab';
      label.title = t.url || '';
      label.onclick = function () {
        command('select', { id: t.id });
      };
      var close = document.createElement('button');
      close.type = 'button';
      close.className = 'close';
      close.textContent = '×';
      close.setAttribute('aria-label', 'Close tab');
      close.onclick = function () {
        command('close', { id: t.id });
      };
      tab.append(label, close);
      strip.append(tab);
    });
    var add = document.createElement('button');
    add.type = 'button';
    add.className = 'web-browser-view-add';
    add.textContent = '+';
    add.setAttribute('aria-label', 'New tab');
    add.onclick = function () {
      command('new');
    };
    strip.append(add);
    var tab = active();
    if (urlInput && document.activeElement !== urlInput) urlInput.value = (tab && tab.url) || '';
  }

  function refreshState() {
    return api('/state')
      .then(function (next) {
        state = next || state;
        renderTabs();
      })
      .catch(function () {});
  }

  let socket,
    request,
    retry,
    stateTimer,
    wanted = false,
    running = false;
  let painting = Promise.resolve(),
    sequence = 0,
    pending = 0;
  const ctx = img.getContext('2d', { alpha: false });
  function resetPixels() {
    sequence = 0;
    frame = null;
    ctx.clearRect(0, 0, img.width, img.height);
  }
  function size() {
    const box = view.getBoundingClientRect();
    return { type: 'size', width: Math.round(box.width), height: Math.round(box.height) };
  }
  function resize() {
    if (socket?.readyState === 1) socket.send(JSON.stringify(size()));
  }
  new ResizeObserver(resize).observe(view);
  async function paint(meta, blob, token) {
    if (token !== loopToken) return;
    if (meta.base !== undefined && (meta.base !== sequence || meta.tabId !== frame?.tabId))
      throw Error('Lost frame');
    if (meta.unchanged) {
      sequence = meta.seq;
      return;
    }
    const bitmap = await createImageBitmap(blob);
    try {
      if (token !== loopToken) return;
      if (!meta.rect) {
        if (img.width !== bitmap.width) img.width = bitmap.width;
        if (img.height !== bitmap.height) img.height = bitmap.height;
      }
      if (meta.copy) {
        const { from, to, height } = meta.copy;
        ctx.drawImage(img, 0, from, img.width, height, 0, to, img.width, height);
      }
      ctx.drawImage(bitmap, meta.rect?.x || 0, meta.rect?.y || 0);
      frame = meta;
      sequence = meta.seq;
      note.hidden = true;
    } finally {
      bitmap.close();
    }
  }
  function connect(token) {
    const url = new URL('/api/browser-view/socket', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = (socket = new WebSocket(url));
    ws.binaryType = 'arraybuffer';
    let connected = false;
    ws.onopen = () => {
      if (token !== loopToken) return ws.close();
      connected = true;
      resize();
    };
    ws.onmessage = ({ data }) => {
      if (token !== loopToken) return;
      if (data === 'changed') {
        refreshState();
        return;
      }
      if (++pending > 12) {
        ws.close();
        return;
      }
      painting = painting
        .then(async () => {
          if (token !== loopToken) return;
          const n = new DataView(data).getUint32(0);
          const meta = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, n)));
          await paint(meta, new Blob([data.slice(4 + n)], { type: 'image/png' }), token);
        })
        .catch(() => ws.close())
        .finally(() => {
          if (token === loopToken) pending--;
        });
    };
    ws.onclose = () => {
      if (token !== loopToken) return;
      socket = null;
      if (!connected) return poll(token);
      resetPixels();
      note.hidden = false;
      note.textContent = 'Reconnecting…';
      const next = ++loopToken;
      pending = 0;
      retry = setTimeout(() => connect(next), 400);
    };
  }
  // Proxies without WebSocket upgrades still show the same Chromium pixels.
  async function poll(token) {
    while (token === loopToken) {
      try {
        const { width, height } = size();
        request = new AbortController();
        const response = await fetch(
          '/api/browser-view/frame?' +
            new URLSearchParams({
              after: sequence,
              w: width,
              h: height,
              client,
            }),
          { credentials: 'include', signal: request.signal, cache: 'no-store' },
        );
        if (!response.ok) throw Error('Browser unavailable');
        const { data, ...meta } = await response.json();
        if (data)
          await paint(
            meta,
            new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'image/png' }),
            token,
          );
      } catch {
        if (token !== loopToken) return;
        note.hidden = false;
        note.textContent = 'Waiting for Mia’s browser…';
        await new Promise((resolve) => setTimeout(resolve, 1500));
      }
    }
  }
  function syncVisibility() {
    const next = wanted && !document.hidden && !overlay.hidden;
    if (next === running) return;
    running = next;
    loopToken++;
    clearTimeout(retry);
    clearInterval(stateTimer);
    request?.abort();
    socket?.close();
    socket = null;
    pending = 0;
    pressed = false;
    resetPixels();
    if (!running) return;
    ['localBrowserBlocked', 'localBrowserEmpty'].forEach((id) => {
      const node = document.getElementById(id);
      if (node) node.hidden = true;
    });
    note.textContent = 'Connecting to Mia’s browser…';
    note.hidden = false;
    refreshState();
    stateTimer = setInterval(refreshState, 1500);
    connect(loopToken);
    view.focus({ preventScroll: true });
  }
  function setOpen(visible) {
    wanted = visible;
    syncVisibility();
  }
  document.addEventListener('visibilitychange', syncVisibility);
  new MutationObserver(syncVisibility).observe(overlay, { attributes: true, attributeFilter: ['hidden'] });
  window.addEventListener('pagehide', () => {
    const resume = wanted;
    setOpen(false);
    wanted = resume;
  });
  window.addEventListener('pageshow', syncVisibility);
  let queue = Promise.resolve();
  function transmit(message) {
    if (socket?.readyState === 1) {
      socket.send(JSON.stringify(message));
      return;
    }
    const token = loopToken;
    queue = queue
      .then(() => {
        if (token !== loopToken) return;
        return message.type === 'input'
          ? api('/input', message.input)
          : api('/command', message).then(refreshState);
      })
      .catch(() => {});
  }
  function command(action, extra = {}) {
    transmit({ type: 'command', action, ...extra });
  }
  // Where on the page (in page pixels) a point on the shown frame is. The
  // frame keeps its shape inside the panel (object-fit: contain).
  function pagePoint(event) {
    if (!frame || !frame.width) return null;
    var box = img.getBoundingClientRect();
    var scale = Math.min(box.width / frame.width, box.height / frame.height);
    var left = box.left + (box.width - frame.width * scale) / 2,
      top = box.top + (box.height - frame.height * scale) / 2;
    var x = (event.clientX - left) / scale,
      y = (event.clientY - top) / scale;
    if (x < 0 || y < 0 || x > frame.width || y > frame.height) return null;
    return { x: Math.round(x), y: Math.round(y) };
  }
  var send = function (body) {
    if (!running || !frame) return;
    transmit({ type: 'input', input: { ...body, client, tabId: frame.tabId, documentId: frame.documentId } });
  };
  var pressed = false,
    lastMove = 0;
  view.addEventListener('mousedown', function (event) {
    var p = pagePoint(event);
    if (!p || event.button !== 0) return;
    event.preventDefault();
    view.focus({ preventScroll: true });
    pressed = true;
    send({ type: 'down', x: p.x, y: p.y });
  });
  window.addEventListener('mouseup', function (event) {
    if (!pressed) return;
    pressed = false;
    var p = pagePoint(event) || { x: 0, y: 0 };
    send({ type: 'up', x: p.x, y: p.y });
  });
  view.addEventListener('mousemove', function (event) {
    var now = Date.now();
    if (now - lastMove < 16) return;
    lastMove = now;
    var p = pagePoint(event);
    if (p) send({ type: 'move', x: p.x, y: p.y });
  });
  view.addEventListener(
    'wheel',
    function (event) {
      const p = pagePoint(event);
      if (!p) return;
      event.preventDefault();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? frame.height : 1;
      send({ type: 'wheel', ...p, dx: event.deltaX * unit, dy: event.deltaY * unit });
    },
    { passive: false },
  );
  var KEYS = {
    Enter: 1,
    Backspace: 1,
    Tab: 1,
    Escape: 1,
    Delete: 1,
    ArrowLeft: 1,
    ArrowRight: 1,
    ArrowUp: 1,
    ArrowDown: 1,
    Home: 1,
    End: 1,
    PageUp: 1,
    PageDown: 1,
  };
  view.addEventListener('keydown', function (event) {
    if (event.isComposing) return;
    if (
      event.key.length === 1 &&
      (event.getModifierState('AltGraph') ||
        (event.altKey && !event.metaKey && (!event.ctrlKey || event.key === '@')))
    ) {
      event.preventDefault();
      send({ type: 'text', text: event.key });
      return;
    }
    var mods = [];
    if (event.shiftKey) mods.push('shift');
    if (event.ctrlKey) mods.push('control');
    if (event.altKey) mods.push('alt');
    if (event.metaKey) mods.push('meta');
    var command = event.ctrlKey || event.metaKey;
    if (event.metaKey && /^Arrow/.test(event.key)) {
      event.preventDefault();
      send({
        type: 'key',
        key: ['ArrowLeft', 'ArrowUp'].includes(event.key) ? 'Home' : 'End',
        modifiers: [
          ...(event.shiftKey ? ['shift'] : []),
          ...(['ArrowUp', 'ArrowDown'].includes(event.key) ? ['control'] : []),
        ],
      });
      return;
    }
    if (event.altKey && /^(ArrowLeft|ArrowRight|Backspace|Delete)$/.test(event.key))
      mods = event.shiftKey ? ['shift', 'control'] : ['control'];
    // Pasting goes through the paste event, which can read the clipboard.
    if (command && event.key.toLowerCase() === 'v') return;
    if (KEYS[event.key]) {
      event.preventDefault();
      send({ type: 'key', key: event.key, modifiers: mods });
      return;
    }
    if (command && /^[a-z0-9]$/i.test(event.key)) {
      event.preventDefault();
      send({
        type: 'key',
        key: event.key.toLowerCase(),
        modifiers: mods.map(function (m) {
          return m === 'meta' ? 'control' : m;
        }),
      });
      return;
    }
    if (event.key.length === 1 && !command) {
      event.preventDefault();
      send({ type: 'text', text: event.key });
    }
  });
  view.addEventListener('paste', function (event) {
    var text = event.clipboardData && event.clipboardData.getData('text/plain');
    if (text) {
      event.preventDefault();
      send({ type: 'text', text: text });
    }
  });

  window.miaNativeBrowser = {
    render: function (visible) {
      setOpen(!!visible);
    },
    refresh: refreshState,
    navigate: function (target) {
      command('navigate', { value: String(target || '') });
      view.focus({ preventScroll: true });
      return true;
    },
    openTab: function (url) {
      command('new');
      command('navigate', { value: String(url || '') });
    },
    action: function (name) {
      if (name === 'back' || name === 'forward' || name === 'reload') command(name);
    },
    menuAction: function () {},
    coverForSuggestions: function () {},
    counts: function () {
      return { tabs: (state.tabs || []).length, groups: 0 };
    },
    currentPage: function () {
      var tab = active();
      return tab ? { url: tab.url, title: tab.title } : null;
    },
  };
  ['localBrowserBackBtn', 'localBrowserForwardBtn', 'localBrowserReloadBtn'].forEach(function (id) {
    var button = document.getElementById(id);
    if (button) button.disabled = false;
  });
})();
