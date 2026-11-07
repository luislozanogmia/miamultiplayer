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
    return fetch('/api/browser-view' + path, body ? {
      method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body),
    } : { credentials: 'include', headers: { Accept: 'application/json' } }).then(function (res) {
      return res.json().then(function (data) { if (!res.ok) throw new Error(data && data.error || 'Mia browser is not available.'); return data; });
    });
  };

  var open = false, seq = 0, frame = null, state = { tabs: [], activeId: null }, loopToken = 0;
  // This page's id, so the page is laid out at the size of the viewer in use.
  var client = Math.random().toString(36).slice(2, 12);
  var view = document.createElement('div');
  view.className = 'web-browser-view';
  view.tabIndex = 0;
  view.setAttribute('role', 'application');
  view.setAttribute('aria-label', 'Web page');
  var img = document.createElement('img');
  img.alt = ''; img.draggable = false; img.hidden = true;
  // Mirror mode: the page itself, drawn here by Mia's player (mirror.html).
  // Only Mia's own code runs in the player; rrweb draws the copied site into
  // an inner frame the browser keeps scripts out of, so no site code runs.
  // Same-origin is needed for rrweb to reach that inner frame. Pictures are
  // the fallback.
  var player = document.createElement('iframe');
  player.className = 'web-browser-view-mirror';
  player.setAttribute('sandbox', 'allow-scripts allow-same-origin');
  player.setAttribute('title', 'Web page');
  player.src = '/mirror.html';
  // Takes the pointer and keys for the copy, which only displays.
  var shield = document.createElement('div');
  shield.className = 'web-browser-view-shield';
  var note = document.createElement('div');
  note.className = 'web-browser-view-note';
  note.textContent = 'Connecting to Mia’s browser…';
  view.append(img, player, shield, note);
  var mode = 'mirror', mirrorSeq = 0, playerReady = false, pending = [], mirrorShown = { scale: 1, width: 0, height: 0 }, mirrorFailures = 0;
  window.addEventListener('message', function (event) {
    if (event.source !== player.contentWindow || !event.data) return;
    if (event.data.type === 'mia-mirror-ready') {
      playerReady = true;
      pending.splice(0).forEach(function (message) { player.contentWindow.postMessage(message, '*'); });
    }
    if (event.data.type === 'mia-mirror-error') console.warn('Mia page mirror:', event.data.message);
    if (event.data.type === 'mia-mirror-scale') mirrorShown = { scale: event.data.scale || 1, width: event.data.width, height: event.data.height };
  });
  function toPlayer(message) {
    if (playerReady) player.contentWindow.postMessage(message, '*');
    else pending.push(message);
  }
  screen.append(view);
  var strip = document.createElement('div');
  strip.className = 'web-browser-view-tabs';
  strip.setAttribute('role', 'tablist');
  if (tabsRow) tabsRow.insertBefore(strip, document.getElementById('localBrowserCloseBtn'));

  function active() { return (state.tabs || []).filter(function (t) { return t.id === state.activeId; })[0] || null; }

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
      label.onclick = function () { api('/command', { action: 'select', id: t.id }).then(refreshState); };
      var close = document.createElement('button');
      close.type = 'button'; close.className = 'close'; close.textContent = '×';
      close.setAttribute('aria-label', 'Close tab');
      close.onclick = function () { api('/command', { action: 'close', id: t.id }).then(refreshState); };
      tab.append(label, close);
      strip.append(tab);
    });
    var add = document.createElement('button');
    add.type = 'button'; add.className = 'web-browser-view-add'; add.textContent = '+';
    add.setAttribute('aria-label', 'New tab');
    add.onclick = function () { api('/command', { action: 'new' }).then(refreshState); };
    strip.append(add);
    var tab = active();
    if (urlInput && document.activeElement !== urlInput) urlInput.value = tab && tab.url || '';
  }

  function refreshState() {
    return api('/state').then(function (next) { state = next || state; renderTabs(); }).catch(function () {});
  }

  // One live connection: page changes are pushed as they happen, and input
  // goes out on the same line. If it can't open or drops, long polling
  // (mirrorLoop) takes over.
  var socket = null;
  function sendSize() {
    if (!socket || socket.readyState !== 1) return;
    var box = view.getBoundingClientRect();
    socket.send(JSON.stringify({ type: 'size', width: Math.round(box.width), height: Math.round(box.height) }));
  }
  function openSocket(token) {
    if (!open || token !== loopToken || mode !== 'mirror') return;
    var url = (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api/browser-view/socket?client=' + client;
    var live = false;
    try { socket = new WebSocket(url); } catch (_) { socket = null; mirrorLoop(token); return; }
    socket.onopen = function () { live = true; sendSize(); };
    socket.onmessage = function (event) {
      if (token !== loopToken) return;
      var data; try { data = JSON.parse(event.data); } catch (_) { return; }
      if (data.type === 'mirror') {
        toPlayer({ type: 'mia-mirror', reset: !!data.reset, events: data.events || [] });
        if ((data.events || []).length) note.hidden = true;
        mirrorSeq = data.seq || mirrorSeq;
      } else if (data.type === 'changed') refreshState();
    };
    socket.onclose = function () {
      socket = null;
      if (!open || token !== loopToken) return;
      // Dropped after working: reconnect. Never opened: poll instead.
      if (live) setTimeout(function () { openSocket(token); }, 500); else mirrorLoop(token);
    };
  }
  if (window.ResizeObserver) new ResizeObserver(sendSize).observe(view);

  // Page changes arrive by long poll: the backend waits up to a second.
  function mirrorLoop(token) {
    if (!open || token !== loopToken || mode !== 'mirror') return;
    var box = view.getBoundingClientRect();
    api('/mirror?after=' + mirrorSeq + '&w=' + Math.round(box.width) + '&h=' + Math.round(box.height) + '&client=' + client).then(function (next) {
      if (token !== loopToken) return;
      mirrorFailures = 0;
      if (next && (next.events.length || next.reset)) {
        toPlayer({ type: 'mia-mirror', reset: !!next.reset, events: next.events });
        if (next.events.length) note.hidden = true;
      }
      if (next) mirrorSeq = next.seq;
      mirrorLoop(token);
    }).catch(function () {
      if (token !== loopToken) return;
      // Mirroring isn't available here (or this page won't copy): pictures.
      if (++mirrorFailures >= 3) { useFrames(token); return; }
      setTimeout(function () { mirrorLoop(token); }, 1000);
    });
  }
  function useFrames(token) {
    mode = 'frames'; player.hidden = true; img.hidden = false;
    frameLoop(token);
  }

  // Frames arrive by long poll: the backend waits until the page changes.
  function frameLoop(token) {
    if (!open || token !== loopToken) return;
    var box = view.getBoundingClientRect();
    api('/frame?after=' + seq + '&w=' + Math.round(box.width) + '&h=' + Math.round(box.height) + '&client=' + client).then(function (next) {
      if (token !== loopToken) return;
      if (next && next.data) {
        frame = next; seq = next.seq;
        img.src = 'data:image/jpeg;base64,' + next.data;
        note.hidden = true;
      } else if (next && !next.data && !(state.tabs || []).length) {
        note.hidden = false; note.textContent = 'No tab open. Type an address above.';
      }
      frameLoop(token);
    }).catch(function (error) {
      note.hidden = false; note.textContent = error.message;
      setTimeout(function () { frameLoop(token); }, 2000);
    });
  }
  var stateTimer = null;
  function setOpen(visible) {
    if (visible === open) return;
    open = visible;
    loopToken++;
    clearInterval(stateTimer);
    if (socket) { try { socket.close(); } catch (_) { /* already closed */ } socket = null; }
    if (!open) return;
    ['localBrowserBlocked', 'localBrowserEmpty'].forEach(function (id) { var node = document.getElementById(id); if (node) node.hidden = true; });
    refreshState();
    stateTimer = setInterval(refreshState, 1500);
    mirrorSeq = 0;
    if (mode === 'mirror') openSocket(loopToken); else frameLoop(loopToken);
    setTimeout(function () { view.focus({ preventScroll: true }); }, 0);
  }

  // Where on the page (in page pixels) a point on the shown frame is. The
  // frame keeps its shape inside the panel (object-fit: contain).
  function pagePoint(event) {
    if (mode === 'mirror') {
      // The player draws the page from the panel's top-left at mirrorShown.scale.
      var area = view.getBoundingClientRect(), s = mirrorShown.scale || 1;
      var mx = (event.clientX - area.left) / s, my = (event.clientY - area.top) / s;
      if (mx < 0 || my < 0) return null;
      // Past the copy's edge still reaches the page, at its edge.
      if (mirrorShown.width) mx = Math.min(mx, mirrorShown.width - 1);
      if (mirrorShown.height) my = Math.min(my, mirrorShown.height - 1);
      return { x: Math.round(mx), y: Math.round(my) };
    }
    if (!frame || !frame.width) return null;
    var box = img.getBoundingClientRect();
    var scale = Math.min(box.width / frame.width, box.height / frame.height);
    var left = box.left + (box.width - frame.width * scale) / 2, top = box.top + (box.height - frame.height * scale) / 2;
    var x = (event.clientX - left) / scale, y = (event.clientY - top) / scale;
    if (x < 0 || y < 0 || x > frame.width || y > frame.height) return null;
    return { x: Math.round(x), y: Math.round(y) };
  }
  var send = function (body) {
    body.client = client;
    if (socket && socket.readyState === 1) { socket.send(JSON.stringify({ type: 'input', input: body })); return Promise.resolve(); }
    return api('/input', body).catch(function () {});
  };
  var pressed = false, lastMove = 0;
  view.addEventListener('mousedown', function (event) {
    var p = pagePoint(event); if (!p || event.button !== 0) return;
    event.preventDefault(); view.focus({ preventScroll: true });
    pressed = true; send({ type: 'down', x: p.x, y: p.y });
  });
  window.addEventListener('mouseup', function (event) {
    if (!pressed) return; pressed = false;
    var p = pagePoint(event) || { x: 0, y: 0 };
    send({ type: 'up', x: p.x, y: p.y });
  });
  view.addEventListener('mousemove', function (event) {
    var now = Date.now(); if (now - lastMove < 80) return; lastMove = now;
    var p = pagePoint(event); if (p) send({ type: 'move', x: p.x, y: p.y });
  });
  var wheel = { dx: 0, dy: 0, timer: null, x: 0, y: 0 };
  view.addEventListener('wheel', function (event) {
    var p = pagePoint(event); if (!p) return;
    event.preventDefault();
    wheel.dx += event.deltaX; wheel.dy += event.deltaY; wheel.x = p.x; wheel.y = p.y;
    if (wheel.timer) return;
    wheel.timer = setTimeout(function () {
      send({ type: 'wheel', x: wheel.x, y: wheel.y, dx: wheel.dx, dy: wheel.dy });
      wheel.dx = wheel.dy = 0; wheel.timer = null;
    }, 50);
  }, { passive: false });
  var KEYS = { Enter: 1, Backspace: 1, Tab: 1, Escape: 1, Delete: 1, ArrowLeft: 1, ArrowRight: 1, ArrowUp: 1, ArrowDown: 1, Home: 1, End: 1, PageUp: 1, PageDown: 1 };
  view.addEventListener('keydown', function (event) {
    var mods = [];
    if (event.shiftKey) mods.push('shift'); if (event.ctrlKey) mods.push('control'); if (event.altKey) mods.push('alt'); if (event.metaKey) mods.push('meta');
    var command = event.ctrlKey || event.metaKey;
    // Pasting goes through the paste event, which can read the clipboard.
    if (command && event.key.toLowerCase() === 'v') return;
    if (KEYS[event.key]) { event.preventDefault(); send({ type: 'key', key: event.key, modifiers: mods }); return; }
    if (command && /^[a-z0-9]$/i.test(event.key)) { event.preventDefault(); send({ type: 'key', key: event.key.toLowerCase(), modifiers: mods.map(function (m) { return m === 'meta' ? 'control' : m; }) }); return; }
    if (event.key.length === 1 && !command) { event.preventDefault(); send({ type: 'text', text: event.key }); }
  });
  view.addEventListener('paste', function (event) {
    var text = event.clipboardData && event.clipboardData.getData('text/plain');
    if (text) { event.preventDefault(); send({ type: 'text', text: text }); }
  });

  window.miaNativeBrowser = {
    render: function (visible) { setOpen(!!visible); },
    refresh: refreshState,
    navigate: function (target) { api('/command', { action: 'navigate', value: String(target || '') }).then(refreshState); view.focus({ preventScroll: true }); return true; },
    openTab: function (url) { api('/command', { action: 'new' }).then(function () { return api('/command', { action: 'navigate', value: String(url || '') }); }).then(refreshState); },
    action: function (name) { if (name === 'back' || name === 'forward' || name === 'reload') api('/command', { action: name }); },
    menuAction: function () {},
    coverForSuggestions: function () {},
    counts: function () { return { tabs: (state.tabs || []).length, groups: 0 }; },
    currentPage: function () { var tab = active(); return tab ? { url: tab.url, title: tab.title } : null; },
  };
  ['localBrowserBackBtn', 'localBrowserForwardBtn', 'localBrowserReloadBtn'].forEach(function (id) {
    var button = document.getElementById(id); if (button) button.disabled = false;
  });
})();
