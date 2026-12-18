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
  img.alt = ''; img.draggable = false;
  var note = document.createElement('div');
  note.className = 'web-browser-view-note';
  note.textContent = 'Connecting to Mia’s browser…';
  view.append(img, note);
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
    if (!open) return;
    ['localBrowserBlocked', 'localBrowserEmpty'].forEach(function (id) { var node = document.getElementById(id); if (node) node.hidden = true; });
    refreshState();
    stateTimer = setInterval(refreshState, 1500);
    frameLoop(loopToken);
    setTimeout(function () { view.focus({ preventScroll: true }); }, 0);
  }

  // Where on the page (in page pixels) a point on the shown frame is. The
  // frame keeps its shape inside the panel (object-fit: contain).
  function pagePoint(event) {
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
