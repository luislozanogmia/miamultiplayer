/* Native desktop browser UI. Page rendering stays outside the Mia renderer. */
(function () {
  'use strict';
  // The Mac desktop window has no title bar, so the top row of the app
  // leaves room for the window buttons and works as the drag handle.
  if (window.miaDesktop && /Mac/i.test(navigator.platform || '')) document.documentElement.classList.add('mac-inset-titlebar');
  var bridge = window.miaDesktop && window.miaDesktop.browser;
  var botNamesSeen = {};
  // Mia's side pane: hide it for a full-width browser, or drag its left edge
  // to resize it. Both choices are remembered on this device.
  var MIA_PANE_KEY = 'mia.browser.miaPane';
  var MIA_PANE_MIN = 320;
  var miaToggle = document.getElementById('localBrowserMiaToggle');
  var miaPane = { width: null, collapsed: false };
  try { Object.assign(miaPane, JSON.parse(localStorage.getItem(MIA_PANE_KEY) || '{}')); } catch (_paneReadError) {}
  function miaPaneMax() { return Math.max(MIA_PANE_MIN, Math.min(720, Math.round(window.innerWidth * 0.6))); }
  function saveMiaPane() { try { localStorage.setItem(MIA_PANE_KEY, JSON.stringify(miaPane)); } catch (_paneWriteError) {} }
  function applyMiaPane() {
    if (miaPane.width) {
      miaPane.width = Math.min(miaPaneMax(), Math.max(MIA_PANE_MIN, miaPane.width));
      document.body.style.setProperty('--browser-mia-pane-width', miaPane.width + 'px');
    } else {
      document.body.style.removeProperty('--browser-mia-pane-width');
    }
    document.body.classList.toggle('browser-mia-collapsed', !!miaPane.collapsed);
    if (miaToggle && !chatRightPane()) {
      var label = miaPane.collapsed ? 'Show Mia' : 'Hide Mia';
      miaToggle.title = label; miaToggle.setAttribute('aria-label', label);
      miaToggle.setAttribute('aria-pressed', String(!miaPane.collapsed));
    }
  }
  // In the chat, the right pane is the conversation's details.
  function chatRightPane() { return docked === 'chat' && window.miaChatRightPane; }
  function syncRightToggle() {
    var chat = chatRightPane();
    if (!chat || !miaToggle) return applyMiaPane();
    var open = chat.open();
    miaToggle.title = open ? 'Hide details' : 'Show details';
    miaToggle.setAttribute('aria-label', miaToggle.title);
    miaToggle.setAttribute('aria-pressed', String(open));
  }
  // The pane also opens and closes from inside the app (its own button, the
  // bot editor), and the app loads after this file: both must reach the toggle.
  window.miaSyncRightToggle = syncRightToggle;
  var detailsPane = document.getElementById('chatInfoPane');
  if (detailsPane) new MutationObserver(syncRightToggle).observe(detailsPane, { attributes: true, attributeFilter: ['class'] });
  if (miaToggle) miaToggle.onclick = function () {
    if (chatRightPane()) { chatRightPane().toggle(); syncRightToggle(); return; }
    miaPane.collapsed = !miaPane.collapsed; applyMiaPane(); saveMiaPane();
  };
  var miaResize = document.createElement('div');
  miaResize.className = 'local-browser-mia-resize';
  miaResize.setAttribute('role', 'separator');
  miaResize.setAttribute('aria-orientation', 'vertical');
  miaResize.setAttribute('aria-label', 'Resize Mia panel');
  miaResize.title = 'Drag to resize. Double-click to reset.';
  document.body.append(miaResize);
  miaResize.addEventListener('pointerdown', function (event) {
    if (event.button !== 0) return;
    event.preventDefault();
    miaResize.setPointerCapture(event.pointerId);
    document.body.classList.add('browser-mia-resizing');
    function move(e) {
      miaPane.width = window.innerWidth - e.clientX;
      applyMiaPane();
    }
    function end() {
      miaResize.removeEventListener('pointermove', move);
      miaResize.removeEventListener('pointerup', end);
      miaResize.removeEventListener('pointercancel', end);
      document.body.classList.remove('browser-mia-resizing');
      saveMiaPane();
    }
    miaResize.addEventListener('pointermove', move);
    miaResize.addEventListener('pointerup', end);
    miaResize.addEventListener('pointercancel', end);
  });
  miaResize.addEventListener('dblclick', function () { miaPane.width = null; applyMiaPane(); saveMiaPane(); });
  window.addEventListener('resize', function () { if (miaPane.width) applyMiaPane(); });
  applyMiaPane();
  if (!bridge) return;
  var screen = document.getElementById('localBrowserScreen');
  var overlay = document.getElementById('localBrowserOverlay');
  if (!screen || !overlay) return;
  var input = document.getElementById('localBrowserUrl');
  var dot = document.getElementById('localBrowserDot');
  var status = document.getElementById('localBrowserStatus');
  var chromeSignInButton = document.getElementById('localBrowserChromeSignInBtn');
  var chromeHandoffBar = document.getElementById('localBrowserChromeHandoff');
  var chromeImportButton = document.getElementById('localBrowserChromeImportBtn');
  var chromeCancelButton = document.getElementById('localBrowserChromeCancelBtn');
  var foot = overlay.querySelector('.local-browser-foot');
  var strip = document.createElement('div');
  strip.className = 'native-browser-tabs';
  strip.setAttribute('role', 'tablist');
  strip.setAttribute('aria-label', 'Browser tabs');
  // Tabs row also hosts the close-browser button (moved here from the
  // url-bar row so the window closes like a tab strip, not a toolbar).
  var tabsRow = document.getElementById('localBrowserTabsRow');
  // The mote (bots menu) button leads the row, then the tabs, then the
  // close button at the far right — like a browser profile button.
  if (tabsRow) tabsRow.insertBefore(strip, document.getElementById('localBrowserCloseBtn'));
  else overlay.querySelector('.local-browser-toolbar').before(strip);
  // New-tab button follows the last tab, like Chrome, and sticks to the
  // strip's edge once the tabs overflow so it is always in reach.
  var add = document.createElement('button');
  add.type = 'button'; add.className = 'native-browser-new-tab';
  add.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"></path></svg>';
  add.title = 'Search or start something'; add.setAttribute('aria-label', 'Search or start something');
  // The same in every view: the bar opens with its ways to start something.
  // The browser needs a tab for the address to open in, so it makes one first.
  add.onclick = function () {
    var open = function () { focusLocation(); window.miaOpenStartRows(); };
    (docked === 'browser' ? command('new') : Promise.resolve()).then(open);
  };
  // In a session, right-click + for a tab the team doesn't get.
  add.addEventListener('contextmenu', function (event) {
    if (!window.MiaSpaceUI || window.MiaSpaceUI.sessionGroup() === null) return;
    event.preventDefault();
    command('privateTabMenu');
  });
  strip.append(add);
  // » lists the groups a crowded strip had no room for. It sits outside the
  // scrolling strip so it is always in reach.
  var more = document.createElement('button');
  more.type = 'button'; more.className = 'native-browser-groups-more'; more.hidden = true;
  more.textContent = '\u00bb';
  more.onclick = function () { command('groupOverflowMenu', { groupIds: (more.groupIds || []).slice() }); };
  // Right-click on Back or Forward lists the pages that way, under the button.
  [['localBrowserBackBtn', 'back'], ['localBrowserForwardBtn', 'forward']].forEach(function (pair) {
    var button = document.getElementById(pair[0]);
    if (!button) return;
    button.addEventListener('contextmenu', function (event) {
      event.preventDefault();
      var rect = button.getBoundingClientRect();
      command('historyMenu', { direction: pair[1], x: rect.left, y: rect.bottom + 4 });
    });
  });
  strip.after(more);
  var findBar = document.createElement('div');
  findBar.className = 'native-browser-find'; findBar.hidden = true;
  var findInput = document.createElement('input');
  findInput.type = 'search'; findInput.placeholder = 'Find in page'; findInput.setAttribute('aria-label', 'Find in page');
  var findResult = document.createElement('span');
  findResult.setAttribute('aria-live', 'polite');
  findBar.append(findInput, findResult);
  [['Previous match', '\u2191', false], ['Next match', '\u2193', true], ['Close find', '\u00d7', null]].forEach(function (item) {
    var button = document.createElement('button'); button.type = 'button';
    button.textContent = item[1]; button.setAttribute('aria-label', item[0]);
    button.onclick = function () {
      if (item[2] === null) closeFind();
      else command('find', { value: findInput.value, next: true, forward: item[2] });
    };
    findBar.append(button);
  });
  screen.before(findBar);
  // Split view: one page, two side by side or four in a grid. The native
  // side holds which tab is in each pane and sends the panes' rectangles in
  // the tab state; this draws the button's icon, the focused pane's outline
  // (in the gap, since pages draw above the HTML) and the empty panes.
  var SPLIT_FRAME = '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5"></rect>';
  var SPLIT_ICONS = { 1: SPLIT_FRAME, 2: SPLIT_FRAME + '<path d="M12 4.5v15"></path>', 4: SPLIT_FRAME + '<path d="M12 4.5v15M3.5 12h17"></path>' };
  var SPLIT_LABELS = { 1: 'One page', 2: 'Two side by side', 4: 'Four in a grid' };
  var splitBtn = document.getElementById('localBrowserSplitBtn');
  var splitLayer = document.createElement('div');
  splitLayer.className = 'local-browser-panes';
  splitLayer.hidden = true;
  screen.append(splitLayer);
  // The choices open as a native menu, which draws above the pages. Its
  // icons are the bar's own line icons, drawn once per theme as small PNGs.
  var splitIconCache = {};
  function splitMenuIcon(mode, color) {
    var key = mode + '|' + color;
    if (splitIconCache[key]) return splitIconCache[key];
    splitIconCache[key] = new Promise(function (resolve) {
      var img = new Image();
      img.onload = function () {
        try {
          var canvas = document.createElement('canvas');
          canvas.width = 32; canvas.height = 32;
          canvas.getContext('2d').drawImage(img, 0, 0, 32, 32);
          resolve(canvas.toDataURL('image/png'));
        } catch (_splitIconError) { resolve(''); }
      };
      img.onerror = function () { resolve(''); };
      img.src = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="32" height="32" fill="none" stroke="' + color + '" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' + SPLIT_ICONS[mode] + '</svg>');
    });
    return splitIconCache[key];
  }
  if (splitBtn) splitBtn.onclick = function () {
    // The native menu follows the app's theme.
    var color = developerModeEnabled() ? '#e8e6e3' : '#474747';
    var rect = splitBtn.getBoundingClientRect();
    Promise.all([1, 2, 4].map(function (mode) { return splitMenuIcon(mode, color); })).then(function (icons) {
      command('splitMenu', { icons: { 1: icons[0], 2: icons[1], 4: icons[2] }, x: rect.left, y: rect.bottom + 4 });
    });
  };
  // Returns whether panes are showing, so the page's own empty and error
  // states step aside for them.
  function renderSplit() {
    var split = state.split || { mode: 1 };
    var mode = SPLIT_ICONS[split.mode] ? split.mode : 1;
    if (splitBtn) {
      var icon = splitBtn.querySelector('svg');
      if (icon && icon.getAttribute('data-mode') !== String(mode)) { icon.innerHTML = SPLIT_ICONS[mode]; icon.setAttribute('data-mode', String(mode)); }
      splitBtn.title = 'Split view: ' + SPLIT_LABELS[mode].toLowerCase();
      splitBtn.setAttribute('aria-label', splitBtn.title);
      splitBtn.setAttribute('aria-pressed', String(mode > 1));
    }
    var rects = split.rects || [];
    var on = mode > 1 && rects.length === mode;
    screen.classList.toggle('split', on);
    splitLayer.hidden = !on;
    if (!on) { if (splitLayer.firstChild) splitLayer.replaceChildren(); splitLayer.drawn = ''; return false; }
    var byId = {};
    state.tabs.forEach(function (t) { byId[t.id] = t; });
    var panes = rects.map(function (rect, index) {
      var t = byId[split.slots[index]] || null;
      return { rect: rect, focused: index === split.focus, tab: t && { id: t.id, url: !!t.url, error: t.error || '' } };
    });
    var drawn = JSON.stringify(panes);
    if (drawn === splitLayer.drawn) return true;
    splitLayer.drawn = drawn;
    splitLayer.replaceChildren.apply(splitLayer, panes.map(function (pane) {
      var node = document.createElement('div');
      node.className = 'local-browser-pane' + (pane.focused ? ' focused' : '');
      node.style.left = pane.rect.x + 'px'; node.style.top = pane.rect.y + 'px';
      node.style.width = pane.rect.width + 'px'; node.style.height = pane.rect.height + 'px';
      var t = pane.tab;
      // A page covers its pane; only a pane without one says something.
      if (t && t.url && !t.error) return node;
      node.classList.add('empty');
      var title = document.createElement('span');
      title.className = 'local-browser-empty-title';
      var line = document.createElement('span');
      if (!t) { title.textContent = 'Pick a tab'; line.textContent = 'Choose a tab above to show it here.'; }
      else if (t.error) { title.textContent = 'Could not load this page'; line.textContent = t.error; }
      else { title.textContent = 'New tab'; line.textContent = 'Type an address above.'; }
      node.append(title, line);
      if (t) node.onclick = function () { command('select', { id: t.id }); };
      return node;
    }));
    return true;
  }
  // Picture in picture: one tab sits in the dock below the chat (a video on
  // its own, or a bot's page shrunk whole) while the person uses the rest.
  // The page itself is a native view; this only reserves its place.
  var pipBtn = document.getElementById('localBrowserPipBtn');
  var pip = document.getElementById('chatPip');
  var pipView = document.getElementById('chatPipView');
  var pipTitle = document.getElementById('chatPipTitle');
  var pipIcon = document.getElementById('chatPipIcon');
  var PIP_MAX_HEIGHT = 0.4;
  var PIP_MIN_HEIGHT = 90;
  var PIP_MIN_CHAT = 180;
  var PIP_HEIGHT_KEY = 'miaPipHeight';
  var pipResize = document.getElementById('chatPipResize');
  var pipPreferred = 0;
  try { pipPreferred = Number(localStorage.getItem(PIP_HEIGHT_KEY)) || 0; } catch (_) {}
  // The most the page can take: the chat column less everything around it,
  // keeping a readable chat above, so the dock never runs past the bottom.
  function pipRoom() {
    var column = pip.parentElement;
    if (!column) return Math.round(window.innerHeight * PIP_MAX_HEIGHT);
    var used = 0;
    Array.prototype.forEach.call(column.children, function (child) {
      if (child === pip || child.id === 'chatThread') return;
      used += child.getBoundingClientRect().height;
    });
    var chrome = pip.getBoundingClientRect().height - pipView.getBoundingClientRect().height;
    return Math.max(PIP_MIN_HEIGHT, column.clientHeight - used - chrome - PIP_MIN_CHAT);
  }
  // Full width of the pane by default, as tall as it fits; a height the
  // person dragged to sticks. The page keeps its shape, so a shorter dock
  // is narrower too.
  function sizePip(dock) {
    if (!dock) return;
    var room = pip.clientWidth - 24;
    var height = Math.round(room * dock.aspect);
    if (!pipPreferred) height = Math.min(height, Math.round(window.innerHeight * PIP_MAX_HEIGHT));
    else height = Math.min(height, pipPreferred);
    height = Math.max(PIP_MIN_HEIGHT, Math.min(height, pipRoom()));
    var width = Math.min(room, Math.round(height / dock.aspect));
    pipView.style.width = width + 'px';
    pipView.style.height = height + 'px';
    pipResize.setAttribute('aria-valuenow', String(height));
  }
  function setPipHeight(height, save) {
    pipPreferred = Math.max(PIP_MIN_HEIGHT, Math.round(height));
    if (save) { try { localStorage.setItem(PIP_HEIGHT_KEY, String(pipPreferred)); } catch (_) {} }
    if (state.dock) sizePip(state.dock);
    layout();
  }
  // Dragging the bar above the dock moves the line between chat and page.
  pipResize.addEventListener('pointerdown', function (event) {
    if (event.button !== 0 || !state.dock) return;
    event.preventDefault();
    var startY = event.clientY, startHeight = pipView.getBoundingClientRect().height;
    pipResize.setPointerCapture(event.pointerId);
    document.body.classList.add('chat-pip-resizing');
    function move(e) { setPipHeight(startHeight + startY - e.clientY, false); }
    function end(e) {
      pipResize.removeEventListener('pointermove', move);
      pipResize.removeEventListener('pointerup', end);
      pipResize.removeEventListener('pointercancel', end);
      document.body.classList.remove('chat-pip-resizing');
      setPipHeight(pipView.getBoundingClientRect().height, true);
    }
    pipResize.addEventListener('pointermove', move);
    pipResize.addEventListener('pointerup', end);
    pipResize.addEventListener('pointercancel', end);
  });
  pipResize.addEventListener('keydown', function (event) {
    var step = event.key === 'ArrowUp' ? 24 : event.key === 'ArrowDown' ? -24 : 0;
    if (!step || !state.dock) return;
    event.preventDefault();
    setPipHeight(pipView.getBoundingClientRect().height + step, true);
  });
  window.addEventListener('resize', function () { if (state && state.dock) { sizePip(state.dock); layout(); } });
  function renderPip() {
    var dock = state.dock;
    var tab = dock && state.tabs.find(function (t) { return t.id === dock.id; });
    pip.hidden = !tab;
    if (!tab) return;
    pip.setAttribute('data-mode', dock.mode);
    var bot = tab.botWorkAt && window.miaBrowserAgents ? window.miaBrowserAgents.name(tab.botWorkAt.botId) : '';
    pipTitle.textContent = bot ? bot + ' \u00b7 ' + (tab.title || tab.url) : (tab.title || tab.url);
    pipTitle.title = tab.title || tab.url;
    pipIcon.hidden = !tab.favicon;
    if (tab.favicon) pipIcon.src = tab.favicon;
    sizePip(dock);
  }
  pipBtn.addEventListener('click', function () { command('dock'); });
  document.getElementById('chatPipBack').addEventListener('click', function () {
    // Picking the docked tab brings it back to the front of the browser.
    if (!state.dock) return;
    if (docked !== 'browser') window.MiaTabStrip.mix.open('browser', state.dock.id);
    else command('select', { id: state.dock.id });
  });
  document.getElementById('chatPipClose').addEventListener('click', function () { command('undock'); });
  new ResizeObserver(function () { if (state.dock) sizePip(state.dock); layout(); }).observe(pip);
  var downloadsBtn = document.getElementById('localBrowserDownloadsBtn');
  var downloadsView = document.getElementById('localBrowserDownloads');
  var downloadsList = document.getElementById('localBrowserDownloadsList');
  var downloadsEmpty = document.getElementById('localBrowserDownloadsEmpty');
  var downloadsClear = document.getElementById('localBrowserDownloadsClear');
  var downloadsOpen = false;
  // The address-bar suggestions also drop over the page, so they get the
  // same still-of-the-page treatment as the Downloads menu.
  var suggestCovered = false;
  var lastDownloads = '';
  var state = { tabs: [], groups: [], activeId: null, downloads: [] };
  var editingGroupId = null;
  var pendingEditGroupId = null;
  var open = false;
  var scheduled = false;
  var lastLayout = '';
  // AI mode's stage covers the whole app. While it is up the page shows only
  // inside the stage's own window: null when there is no stage, false while
  // the stage shows no page, else the rectangle the stage gives the page.
  var staged = null;
  input.placeholder = 'Search everywhere: your computer, Mia app, web search or type web address';
  input.setAttribute('aria-label', 'Search everywhere or type a web address');
  // Drag a tab onto another to put it in that tab's place.
  var tabStrip = window.MiaTabStrip.create(strip, {
    view: 'browser',
    // From the chat or Automations, a browser tab opens the browser at it.
    select: function (id) {
      if (docked !== 'browser') window.MiaTabStrip.mix.open('browser', id);
      else command('select', { id: id });
    },
    close: function (id) { command('close', { id: id }); },
    menu: function (id) { command('tabMenu', { id: id }); },
    move: function (id, target) { command('move', { id: id, index: target.index, groupId: target.groupId }); },
    dragEnd: function () { if (state) render(state); },
  });
  // There is one tab strip: the browser's. The chat and Automations show it
  // too, holding their own tabs; mixed, it holds every view's tabs. It sits
  // in the row of whichever view is showing.
  var docked = 'browser';
  var DOCKS = { chat: 'chatTabsRow', automations: 'automationsTabs', artifacts: 'artifactsTabs', apps: 'appsTabs' };
  function showingView() {
    // Automations also sets the browser's mode class, so it is checked first.
    var classes = document.body.classList;
    if (classes.contains('automations-mode')) return 'automations';
    if (classes.contains('artifacts-mode')) return 'artifacts';
    if (classes.contains('apps-mode')) return 'apps';
    return open || classes.contains('browser-collab-mode') ? 'browser' : 'chat';
  }
  // The address bar goes with the tabs: under them in every view. Every
  // view's bar holds the same few things: the left pane button, the search,
  // the right pane toggle and the chat's "more" dots. Back, Forward, Reload
  // and Downloads only show in the browser; the Automations bar stays in
  // its page.
  var bar = document.getElementById('localBrowserForm');
  var barHome = bar && bar.nextSibling;
  var viewTools = document.createElement('div');
  viewTools.className = 'local-browser-view-tools';
  // The right pane's toggle sits just before the "more" dots that end the row.
  if (bar) miaToggle && miaToggle.parentNode === bar ? miaToggle.after(viewTools) : bar.append(viewTools);
  // The dots that end the row are the open tab's menu, the same as right-clicking it.
  var tabMenuBtn = document.createElement('button');
  tabMenuBtn.type = 'button';
  tabMenuBtn.className = 'ch-icon-btn conv-more-btn';
  tabMenuBtn.id = 'localBrowserTabMenuBtn';
  tabMenuBtn.title = 'Tab options';
  tabMenuBtn.setAttribute('aria-label', 'Tab options');
  tabMenuBtn.setAttribute('aria-haspopup', 'menu');
  tabMenuBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.4"></circle><circle cx="12" cy="12" r="1.4"></circle><circle cx="12" cy="19" r="1.4"></circle></svg>';
  tabMenuBtn.addEventListener('click', function () {
    if (state && state.activeId) command('tabMenu', { id: state.activeId });
  });
  if (bar) viewTools.after(tabMenuBtn);
  var BAR_AFTER = { chat: '#chatTabsRow', automations: '#automationsOverlay .automations-tabs-row', artifacts: '#artifactsOverlay .automations-tabs-row', apps: '#appsOverlay .automations-tabs-row' };
  var VIEW_TOOLS = { chat: '#channelHeader' };
  var toolsHome = null;
  function dockBar(view) {
    if (!bar) return;
    var after = view === 'browser' ? null : document.querySelector(BAR_AFTER[view]);
    if (after && after.nextSibling !== bar) after.after(bar);
    if (!after && view === 'browser' && bar.nextSibling !== barHome) barHome.before(bar);
    var tools = view === 'browser' ? null : document.querySelector(VIEW_TOOLS[view]);
    // A team chat keeps its own header, with its name and who is in it.
    if (tools && tools.querySelector('.ch-stays')) tools = null;
    if (toolsHome && toolsHome.node !== tools) {
      toolsHome.next ? toolsHome.next.before(toolsHome.node) : toolsHome.parent.append(toolsHome.node);
      toolsHome = null;
    }
    if (tools && !toolsHome) {
      toolsHome = { node: tools, parent: tools.parentNode, next: tools.nextSibling };
      viewTools.append(tools);
    }
    dockChatActions(view);
    var was = bar.getAttribute('data-view');
    bar.setAttribute('data-view', view);
    if (was !== view) syncRightToggle();
    // Back in the browser, the bar shows the page it holds again.
    if (view === 'browser' && was && was !== 'browser') {
      var tab = selected();
      showUrl(tab && tab.url || '');
    }
    syncPageNav();
    if (view !== 'browser' && document.activeElement !== input) { input.value = ''; input.classList.remove('is-display-url'); }
  }
  // Back, Forward and Reload act on the page in the browser; in every other
  // view Mia's own history drives them (app.js).
  function syncPageNav() {
    var reload = document.getElementById('localBrowserReloadBtn');
    if (window.miaAppNav && window.miaAppNav.owns()) {
      if (RELOAD_ICON) reload.innerHTML = RELOAD_ICON;
      window.miaAppNav.sync();
      return;
    }
    var tab = state ? selected() : null;
    var url = tab && tab.url || '';
    document.getElementById('localBrowserBackBtn').disabled = !tab || !tab.canGoBack;
    document.getElementById('localBrowserForwardBtn').disabled = !tab || !tab.canGoForward;
    reload.disabled = !url;
    reload.innerHTML = tab && tab.loading ? STOP_ICON : RELOAD_ICON;
    reload.title = tab && tab.loading ? 'Stop loading' : 'Reload';
    reload.setAttribute('aria-label', reload.title);
  }
  // Every view keeps a bot chat's buttons in this bar, last, so its "more"
  // dots end the row. In the chat the whole header moves here; elsewhere the
  // header stays over the conversation pane and only its buttons move. The
  // header redraws itself, so its new buttons are moved again each time.
  var chatActions = null;
  var chatHeaderWatch = null;
  function dockChatActions(view) {
    var header = document.getElementById('channelHeader');
    if (!header) return;
    if (!chatHeaderWatch) {
      chatHeaderWatch = new MutationObserver(function () { dockBar(bar.getAttribute('data-view') || docked); });
      chatHeaderWatch.observe(header, { childList: true });
    }
    var home = viewTools;
    tabMenuBtn.hidden = view !== 'browser';
    if (tabMenuBtn.previousSibling !== viewTools) viewTools.after(tabMenuBtn);
    syncPageNav();
    // The pane toggle sits just before the chat buttons.
    if (miaToggle && bar) {
      if (miaToggle.nextSibling !== viewTools) viewTools.before(miaToggle);
    }
    var parked = chatActions && chatActions.parentNode && chatActions.parentNode !== header ? chatActions : null;
    header.classList.toggle('is-side-pane', view !== 'chat');
    if (header.querySelector(':scope > .ch-stays')) {
      if (parked) parked.remove();
      chatActions = null;
      return;
    }
    if (view === 'chat') {
      if (parked) header.querySelector(':scope > .ch-right') ? parked.remove() : header.append(parked);
      chatActions = null;
      return;
    }
    var actions = header.querySelector(':scope > .ch-right');
    if (!actions) actions = parked;
    if (!actions) return;
    if (parked && parked !== actions) parked.remove();
    chatActions = actions;
    if (actions.parentNode !== home || actions.nextSibling) home.append(actions);
  }
  function dock(view) {
    var host = view === 'browser' ? tabsRow : document.getElementById(DOCKS[view]);
    if (!host) { view = 'browser'; host = tabsRow; }
    if (strip.parentNode !== host) {
      if (view === 'browser' && host) host.insertBefore(strip, document.getElementById('localBrowserCloseBtn'));
      else if (host) host.append(strip);
      strip.after(more);
      tabStrip.reset();
    }
    docked = view;
    dockBar(view);
  }
  tabStrip.host = function () { return docked; };
  // Full-window cards and viewers are added straight to the body; adding or
  // removing one lays the live page out again so it never covers them.
  new MutationObserver(function () { layout(); }).observe(document.body, { childList: true });
  // Not every layer says when it opens or closes, so while a live page is on
  // screen its place is looked at again a few times a second.
  setInterval(function () { if (open || !pip.hidden) layout(); }, 300);
  // A drawer's scrim stays in the page and opens by a class, so a scrim
  // opening or closing lays the live page out again too.
  new MutationObserver(function (changes) {
    if (changes.some(function (change) { return change.target.matches && change.target.matches('.drawer-overlay, .styled-scrim'); })) layout();
  }).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['class'] });
  new MutationObserver(function () {
    if (showingView() !== docked && state) render(state);
    else dockChatActions(bar && bar.getAttribute('data-view') || docked);
  })
    .observe(document.body, { attributes: true, attributeFilter: ['class'] });
  function els(selector) { return Array.prototype.slice.call(strip.querySelectorAll(selector)); }
  // A page without its own icon shows what it is: building blocks for a
  // page or app on this computer, a globe for the web.
  var BLOCKS_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect width="7" height="7" x="14" y="3" rx="1"></rect><path d="M10 21V8a1 1 0 0 0-1-1H4a1 1 0 0 0-1 1v12a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-5a1 1 0 0 0-1-1H3"></path></svg>';
  var GLOBE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="10"></circle><path d="M12 2a14.5 14.5 0 0 0 0 20 14.5 14.5 0 0 0 0-20"></path><path d="M2 12h20"></path></svg>';
  function tabTypeIcon(url) {
    return /^(file:|https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:[/?#]|$))/i.test(String(url || '')) ? BLOCKS_ICON : GLOBE_ICON;
  }
  function restingBlank() { return state.tabs.length === 1 && !state.tabs[0].url && !state.tabs[0].groupId; }
  // Mixed tabs (tab-strip.js): the browser's tabs, shown in the other strips.
  window.MiaTabStrip.mix.register('browser', {
    // The blank tab left after the last one closes is the browser at rest, not
    // a tab you opened, so the other views don't list it.
    tabs: function () { return restingBlank() ? [] : state.tabs.map(function (t) { return { id: t.id, label: t.title || 'New tab', iconUrl: t.favicon, iconHtml: tabTypeIcon(t.url), groupId: t.groupId || null }; }); },
    select: function (id) { command('select', { id: id }); },
    render: function () { if (state) render(state); },
  });
  function selected() { return state.tabs.find(function (tab) { return tab.id === state.activeId; }); }
  function developerModeEnabled() { return document.documentElement.getAttribute('data-theme') === 'developer'; }
  function closeFind() { findBar.hidden = true; command('find', { value: '' }); layout(); }
  function focusLocation() { input.focus(); input.select(); }
  var RELOAD_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12a7 7 0 1 1-2.05-4.95M19 4v4h-4"></path></svg>';
  var STOP_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"></path></svg>';
  // Show the address without its scheme or "www." until the
  // field is focused; editing always starts from the full address.
  function displayUrl(url) {
    if (!/^https?:\/\//i.test(url)) return url;
    return url.replace(/^https?:\/\/(www\.)?/i, '').replace(/\/$/, '');
  }
  function showUrl(url) {
    var focused = document.activeElement === input;
    input.value = focused ? url : displayUrl(url);
    input.classList.toggle('is-display-url', !focused && input.value !== url);
  }
  // A click into the bar selects the whole address when the button comes up,
  // not while it goes down: selecting on focus raced the click's own caret
  // placement and left half the address selected. A drag keeps its selection.
  var selectOnRelease = false;
  input.addEventListener('mousedown', function () { selectOnRelease = document.activeElement !== input; });
  input.addEventListener('mouseup', function () {
    if (!selectOnRelease) return;
    selectOnRelease = false;
    if (input.selectionStart === input.selectionEnd) input.select();
  });
  input.addEventListener('focus', function () {
    var tab = selected();
    if (input.classList.contains('is-display-url') && tab && tab.url) { showUrl(tab.url); if (!selectOnRelease) input.select(); }
  });
  input.addEventListener('blur', function () {
    var tab = selected();
    if (tab && tab.url && (input.value === tab.url || input.value === displayUrl(tab.url))) showUrl(tab.url);
  });
  function chromeSignInError(message) {
    if (!status) return;
    status.textContent = message;
    status.hidden = false;
    setTimeout(function () { if (status.textContent === message) status.hidden = true; }, 6000);
  }
  function chromeSignInAction(action, button) {
    if (button) button.disabled = true;
    return command(action).then(function (result) {
      if (result && result.error) chromeSignInError(result.error);
      else if (result && result.chromeSignInImported) {
        // Cookies can also exist before authentication; the reloaded page is
        // the source of truth for whether ChatGPT accepted the sign-in.
        var message = 'Chrome data copied. Check the reloaded ChatGPT page.';
        if (status) { status.textContent = message; status.hidden = false; }
        setTimeout(function () { if (status && status.textContent === message) status.hidden = true; }, 5000);
      }
    }).finally(function () { if (button) button.disabled = false; });
  }
  if (chromeSignInButton) chromeSignInButton.addEventListener('click', function () { chromeSignInAction('chromeSignInStart', chromeSignInButton); });
  if (chromeImportButton) chromeImportButton.addEventListener('click', function () { chromeSignInAction('chromeSignInFinish', chromeImportButton); });
  if (chromeCancelButton) chromeCancelButton.addEventListener('click', function () { chromeSignInAction('chromeSignInCancel', chromeCancelButton); });
  function command(action, extra) {
    return bridge.command(Object.assign({ action: action }, extra)).then(function (next) {
      if (next && next.error) { status.textContent = next.error; input.setAttribute('aria-invalid', 'true'); }
      else if (next && next.tabs) render(next);
      return next;
    }).catch(function () { status.textContent = 'Browser unavailable'; });
  }
  // While a bot drives the tab in front, the toolbar says so and offers to
  // take over, which stops that bot's reply.
  var botControl = document.createElement('div');
  botControl.className = 'local-browser-bot-control'; botControl.hidden = true;
  botControl.setAttribute('role', 'status');
  var botControlLabel = document.createElement('span');
  var takeOver = document.createElement('button');
  takeOver.type = 'button'; takeOver.className = 'local-browser-take-over'; takeOver.textContent = 'Take over';
  // Follow is a switch. On keeps the page the bot works on in front, so you
  // watch it move from tab to tab; off leaves you where you are.
  var followButton = document.createElement('button');
  followButton.type = 'button'; followButton.className = 'local-browser-follow';
  followButton.setAttribute('role', 'switch');
  followButton.innerHTML = '<span class="local-browser-follow-track" aria-hidden="true"></span>Follow';
  followButton.onclick = function () {
    var botId = botControl.getAttribute('data-bot-id');
    if (followingBot()) follow = null; else if (botId) startFollow(botId);
    render(state);
  };
  // In a call the bar across the window holds who you follow: the name picks
  // the person, the switch turns it on. shared-space-ui.js places this in the bar.
  var callFollow = document.createElement('div');
  callFollow.className = 'mia-space-call-follow'; callFollow.hidden = true;
  var callFollowLabel = document.createElement('span');
  callFollowLabel.className = 'mia-space-call-follow-label';
  var callFollowSwitch = document.createElement('button');
  callFollowSwitch.type = 'button'; callFollowSwitch.className = 'local-browser-follow';
  callFollowSwitch.setAttribute('role', 'switch');
  callFollowSwitch.innerHTML = '<span class="local-browser-follow-track" aria-hidden="true"></span>Follow';
  callFollowSwitch.onclick = function () {
    if (window.MiaSpaceUI) window.MiaSpaceUI.followWorker();
    render(state);
  };
  var followWho = document.createElement('button');
  followWho.type = 'button'; followWho.className = 'local-browser-follow-who'; followWho.hidden = true;
  followWho.setAttribute('aria-haspopup', 'menu'); followWho.setAttribute('aria-expanded', 'false');
  followWho.title = 'Choose who to follow';
  followWho.onclick = function () { setFollowMenuOpen(!followMenuOpen); };
  callFollow.append(callFollowLabel, followWho, callFollowSwitch);
  botControl.append(botControlLabel, followButton, takeOver);
  var urlWrap = overlay.querySelector('.local-browser-url-wrap');
  if (urlWrap) urlWrap.after(botControl);
  takeOver.onclick = function () {
    var botId = botControl.getAttribute('data-bot-id');
    var agents = window.miaBrowserAgents;
    if (!botId || takeOver.disabled || !agents || !agents.takeOver) return;
    takeOver.disabled = true;
    takeOver.textContent = 'Pausing…';
    var page = selected();
    return Promise.resolve().then(function () { return agents.takeOver(botId, page ? page.title || page.url || '' : ''); }).then(function (stopped) {
      if (stopped !== true) return;
      // Control stays with the bot until every cancellation is acknowledged.
      botReleasedAt[botId] = Date.now();
      Object.keys(botHolds).forEach(function (id) { if (botHolds[id].botId === botId) { delete botHolds[id]; delete botDroveAt[id]; } });
      render(state);
    }).catch(function () {
      botControlLabel.textContent = 'Could not stop. The bot may still be working.';
    }).finally(function () {
      takeOver.disabled = false;
      takeOver.textContent = 'Take over';
    });
  };
  var follow = null;
  function followingBot() { return follow ? follow.botId : null; }
  function startFollow(botId) { follow = { botId: botId, tabId: state.activeId, pending: null }; }
  // Runs on every render: moves to the bot's newest page, and stops when you
  // pick another tab yourself or the bot's reply ends.
  function syncFollow() {
    if (!follow) return;
    var agents = window.miaBrowserAgents;
    if (!agents || !agents.isRunning || !agents.isRunning(follow.botId)) { follow = null; return; }
    if (follow.pending !== null) {
      if (state.activeId !== follow.pending) return;
      follow.tabId = follow.pending; follow.pending = null;
    }
    if (state.activeId !== follow.tabId) { follow = null; return; }
    var latest = null;
    state.tabs.forEach(function (t) {
      if (!t.botActivity || t.botActivity.botId !== follow.botId) return;
      if (!latest || (t.botWorkAt ? t.botWorkAt.at : 0) > (latest.botWorkAt ? latest.botWorkAt.at : 0)) latest = t;
    });
    if (!latest || latest.id === follow.tabId) return;
    follow.pending = latest.id;
    command('select', { id: latest.id, follow: true });
  }
  // A tab stays marked from a bot's first command until that bot's reply
  // ends, so the marks don't blink off while it thinks between steps.
  var botHolds = {};
  var lastHeldKey = '';
  var lastHuesKey = '';
  // Tells main which pages stay lit through a running reply, and each bot's
  // color for the glow around the page it works on.
  function syncGlowHolds(working) {
    var agents = window.miaBrowserAgents;
    var hues = agents && agents.hues ? agents.hues() : {};
    var huesKey = JSON.stringify(hues);
    if (huesKey !== lastHuesKey) {
      lastHuesKey = huesKey;
      command('botColors', { hues: hues }).catch(function () {});
    }
    var heldKey = Object.keys(working).sort().join(',');
    if (heldKey !== lastHeldKey) {
      lastHeldKey = heldKey;
      command('botHeld', { ids: Object.keys(working).map(Number) }).catch(function () {});
    }
  }
  var botReleasedAt = {};
  var botHoldTimer = null;
  // A bot has control of a page only while it runs browser commands there,
  // plus a short grace between them. Thinking or working outside the browser
  // in the same reply keeps the tab's working mark but gives control back.
  var CONTROL_GRACE_MS = 8000;
  var botDroveAt = {};
  function botWorking(t) {
    var agents = window.miaBrowserAgents;
    var fresh = t.botActivity && !(Date.now() - (botReleasedAt[t.botActivity.botId] || 0) < 3000) ? t.botActivity : null;
    if (fresh) { botHolds[t.id] = fresh; botDroveAt[t.id] = Date.now(); }
    var hold = botHolds[t.id];
    if (!hold) return null;
    if (fresh) return hold;
    if (agents && agents.isRunning && agents.isRunning(hold.botId)) return hold;
    delete botHolds[t.id];
    delete botDroveAt[t.id];
    return null;
  }
  function botInControl(t) {
    var hold = botWorking(t);
    return hold && Date.now() - (botDroveAt[t.id] || 0) < CONTROL_GRACE_MS ? hold : null;
  }
  function refreshBotHolds() {
    if (botHoldTimer) clearTimeout(botHoldTimer);
    botHoldTimer = null;
    if (!Object.keys(botHolds).length) return;
    // Recheck after the reply may have ended; render() reschedules.
    botHoldTimer = setTimeout(function () { render(state); }, 1000);
  }
  var followMenuOpen = false;
  var followMenuRequested = false;
  var followMenuToken = 0;
  var followMenu = document.createElement('div');
  followMenu.className = 'local-browser-follow-menu'; followMenu.hidden = true;
  followMenu.setAttribute('role', 'menu'); followMenu.setAttribute('aria-label', 'Who to follow');
  // Hangs from the call bar, over the tabs and the still of the page.
  document.body.append(followMenu);
  function renderFollowMenu() {
    followMenu.replaceChildren();
    window.MiaSpaceUI.followPeople().forEach(function (person) {
      var row = document.createElement('button');
      row.type = 'button'; row.className = 'local-browser-follow-person';
      row.setAttribute('role', 'menuitemradio');
      row.setAttribute('aria-checked', person.following ? 'true' : 'false');
      var face = document.createElement('span');
      face.className = 'local-browser-follow-face'; face.style.background = person.color;
      face.textContent = person.name.split(/\s+/).map(function (part) { return part.charAt(0); }).join('').slice(0, 2).toUpperCase();
      var text = document.createElement('span');
      text.className = 'local-browser-follow-text';
      var who = document.createElement('strong'); who.textContent = person.name + (person.host ? ' (host)' : '');
      text.append(who);
      if (person.where) { var where = document.createElement('small'); where.textContent = 'On ' + person.where; text.append(where); }
      row.append(face, text);
      row.onclick = function () {
        setFollowMenuOpen(false);
        window.MiaSpaceUI.followPerson(person.id);
        render(state);
      };
      followMenu.append(row);
    });
  }
  function setFollowMenuOpen(next) {
    var token = ++followMenuToken;
    followMenuRequested = next;
    followWho.setAttribute('aria-expanded', next ? 'true' : 'false');
    if (!next) {
      followMenuOpen = false;
      followMenu.hidden = true;
      layout();
      hideStill();
      return Promise.resolve();
    }
    return showStill().then(function (ready) {
      if (token !== followMenuToken) return;
      if (!ready) return followMenuRequested ? setFollowMenuOpen(true) : undefined;
      var screenBox = screen.getBoundingClientRect();
      // The name can be past the page, over the chat; the list stays over the page.
      followMenu.style.left = Math.max(8, Math.min(screenBox.left + screenBox.width - 268, Math.round(followWho.getBoundingClientRect().left))) + 'px';
      renderFollowMenu();
      followMenuOpen = true;
      followMenu.hidden = false;
      layout();
    });
  }
  // A click anywhere else or Escape closes the list.
  document.addEventListener('mousedown', function (event) {
    if (!followMenuOpen || followMenu.contains(event.target) || followWho.contains(event.target)) return;
    setFollowMenuOpen(false);
  }, true);
  document.addEventListener('keydown', function (event) {
    if (followMenuOpen && event.key === 'Escape') setFollowMenuOpen(false);
  });
  function renderCallFollow() {
    var ui = window.MiaSpaceUI, session = ui ? ui.sessionGroup() : null;
    var shared = session !== null ? ui.activity({ groupId: session }) : null;
    callFollow.hidden = !shared;
    if (!shared) { if (followMenuOpen) setFollowMenuOpen(false); return; }
    callFollowSwitch.hidden = !shared.canFollow;
    var name = document.createElement('strong');
    name.textContent = shared.lead;
    var line = [name, document.createTextNode(shared.rest)];
    var picking = shared.canFollow && ui.followPeople().length > 0;
    followWho.hidden = !picking; callFollowLabel.hidden = picking;
    if (picking) {
      var caret = document.createElement('span');
      caret.className = 'local-browser-follow-caret'; caret.setAttribute('aria-hidden', 'true');
      followWho.replaceChildren(line[0], line[1], caret);
    } else {
      callFollowLabel.replaceChildren(line[0], line[1]);
      if (followMenuOpen) setFollowMenuOpen(false);
    }
    callFollowSwitch.setAttribute('aria-checked', shared.following ? 'true' : 'false');
    callFollowSwitch.title = shared.following ? 'Stop following' : 'Show the tab they work on as they move';
  }
  function renderBotControl(tab) {
    renderCallFollow();
    var activity = tab && botInControl(tab);
    botControl.hidden = !activity;
    if (!activity) { botControl.removeAttribute('data-bot-id'); return; }
    takeOver.hidden = false;
    followButton.hidden = false;
    var name = document.createElement('strong');
    name.textContent = activity.name || 'A bot';
    botControlLabel.replaceChildren(name, document.createTextNode(' has control'));
    botControl.setAttribute('data-bot-id', activity.botId);
    var following = followingBot() === activity.botId;
    followButton.setAttribute('aria-checked', following ? 'true' : 'false');
    followButton.title = following ? 'Stay on this page when ' + (activity.name || 'the bot') + ' moves on'
      : 'Show the page ' + (activity.name || 'the bot') + ' works on as it moves between tabs';
  }
  function layout() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function () {
      scheduled = false;
      var rect = screen.getBoundingClientRect();
      // Full-window cards and viewers (Edit channel, a confirmation, an image)
      // sit in the page too, and so does every drawer or sheet (New channel,
      // Settings, a new message): each one opens with a scrim over the whole
      // window. The docked "Your bots" panel and the details pane have none.
      var dialogOpen = !document.documentElement?.classList?.contains("browser-display") && !!document.querySelector('.app-prompt-overlay.open, .app-confirm-overlay.open, .chat-image-viewer, .drawer-overlay.open, .styled-scrim.open');
      // Native views sit above HTML; hide them while something covers the page.
      // The docked "Your bots" panel doesn't: it narrows the screen instead.
      var visible = open && !overlay.hidden && !downloadsOpen && !suggestCovered && !tabsListOpen && !followMenuOpen && !callMenuCovered && !tipsCovered &&
        !document.body.classList.contains('native-browser-occluded-about') &&
        !document.body.classList.contains('native-browser-occluded-conversation') &&
        !dialogOpen;
      // Anything else laid over the page's place hides it the same way.
      var pageCovered = visible && coveredBy(rect, overlay);
      if (pageCovered) visible = false;
      var payload = { action: 'layout', visible: visible, panelOpen: open,
        bounds: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } };
      var pipRect = pipView.getBoundingClientRect();
      payload.dock = { x: pipRect.x, y: pipRect.y, width: pipRect.width, height: pipRect.height };
      // The dock sits beside the chat, so only full-window layers cover it.
      payload.dockVisible = !pip.hidden && pipRect.width > 0 && pipRect.height > 0 && !dialogOpen && !coveredBy(pipRect, pip);
      // A menu (over a still of the page) or a dialog only covers the page for
      // a while, so the live view steps aside without pausing what it plays.
      if (downloadsOpen || suggestCovered || tabsListOpen || followMenuOpen || callMenuCovered || tipsCovered || dialogOpen || pageCovered) payload.menu = true;
      if (staged !== null) {
        payload = { action: 'layout', visible: !!staged, panelOpen: !!staged, dockVisible: false,
          bounds: staged || { x: 0, y: 0, width: 0, height: 0 } };
      }
      var key = JSON.stringify(payload);
      if (key !== lastLayout) { lastLayout = key; bridge.command(payload).catch(function () {}); }
    });
  }
  // Whether something else in the app is drawn over a rectangle the live page
  // would fill. The page is a native view and always paints above the app, so
  // anything laid over its place (a card, a prompt, a full-window intro) must
  // be found here, whoever made it: nine points across the rectangle are asked
  // what is on top, and the middle, or any three, being something outside
  // `own` counts. One point alone is a toast or a tip at an edge, and the page
  // stays for those.
  function coveredBy(rect, own) {
    if (rect.width < 40 || rect.height < 40) return false;
    var hits = 0, middle = false;
    [0.08, 0.5, 0.92].forEach(function (fy) {
      [0.08, 0.5, 0.92].forEach(function (fx) {
        var top = document.elementFromPoint(rect.x + rect.width * fx, rect.y + rect.height * fy);
        if (!top || own.contains(top)) return;
        hits += 1;
        if (fx === 0.5 && fy === 0.5) middle = true;
      });
    });
    return middle || hits >= 3;
  }
  function render(next) {
    var changedTab = state.activeId !== next.activeId;
    state = next;
    syncStillPage();
    var tab = selected();
    var url = tab && tab.url || '';
    // ChatGPT only, on any tab (a bot's too, signing in for it), never while a bot is driving it.
    if (chromeSignInButton) chromeSignInButton.hidden = !state.chromeSignInAvailable || !/^https:\/\/(?:(?:[a-z0-9-]+\.)*chatgpt\.com|auth\.openai\.com)(?:[/:?#]|$)/i.test(url) || !!(tab && tab.botActivity) || !!state.chromeSignIn;
    if (chromeHandoffBar) chromeHandoffBar.hidden = !state.chromeSignIn;
    if (changedTab || document.activeElement !== input) showUrl(url);
    if (changedTab) { findBar.hidden = true; findResult.textContent = ''; }
    input.setAttribute('aria-invalid', tab && tab.error ? 'true' : 'false');
    syncPageNav();
    renderPip();
    layout();
    overlay.setAttribute('data-loading', tab && tab.loading ? 'true' : 'false');
    var splitOn = renderSplit();
    document.getElementById('localBrowserEmpty').hidden = !!url || splitOn;
    var blocked = document.getElementById('localBrowserBlocked');
    blocked.hidden = !(tab && tab.error) || splitOn;
    if (tab && tab.error) {
      document.getElementById('localBrowserBlockedTitle').textContent = 'Could not load this page';
      document.getElementById('localBrowserBlockedMessage').textContent = tab.error;
      document.getElementById('localBrowserBlockedLink').hidden = true;
    }
    if (dot) {
      dot.setAttribute('data-status', tab && tab.loading ? 'loading' : tab && tab.error ? 'disconnected' : 'connected');
      dot.title = tab && tab.loading ? 'Loading\u2026' : tab && tab.error ? 'Load failed' : 'Connected';
    }
    var timing = tab && tab.timing;
    var parts = [];
    if (developerModeEnabled() && timing) {
      if (timing.fcp) parts.push('First paint ' + (timing.fcp / 1000).toFixed(2) + ' s');
      if (timing.dom) parts.push('DOM ready ' + (timing.dom / 1000).toFixed(2) + ' s');
      if (timing.load) parts.push('Page load ' + (timing.load / 1000).toFixed(2) + ' s');
    }
    // The status line only appears when it has something to say.
    if (state.download) parts.push(state.download);
    foot.textContent = parts.join(' \u00b7 ');
    foot.hidden = !parts.length;
    renderDownloads();
    if (window.MiaBrowserWork) window.MiaBrowserWork.updateBrowserState(state);
    var groups = {};
    (state.groups || []).forEach(function (g) { groups[g.id] = g; });
    var owners = (state.groups || []).map(function (g) {
      if (window.miaBrowserAgents && g.botId && !botNamesSeen[g.botId]) botNamesSeen[g.botId] = window.miaBrowserAgents.name(g.botId);
      return window.miaBrowserAgents && g.botId ? window.miaBrowserAgents.name(g.botId) + '|' + window.miaBrowserAgents.moteHtml(g.botId) : '';
    });
    var working = {};
    state.tabs.forEach(function (t) { var w = botWorking(t); if (w) working[t.id] = w; });
    Object.keys(botHolds).forEach(function (id) { if (!state.tabs.some(function (t) { return String(t.id) === id; })) delete botHolds[id]; });
    syncFollow();
    renderBotControl(tab);
    refreshBotHolds();
    syncGlowHolds(working);
    var front = botGroupFronts(groups, working);
    // Mixed tabs: the other views fold before any of the browser's groups,
    // then the groups fold in what is left.
    var mix = window.MiaTabStrip.mix;
    mix.notify('browser', JSON.stringify(state.tabs.map(function (t) { return [t.id, t.title, t.favicon, t.groupId, !!t.url]; })));
    dock(showingView());
    var here = docked === 'browser';
    var hostTabs = here ? state.tabs : (mix.provider(docked).tabs ? mix.provider(docked).tabs() || [] : []);
    var items = mix.arrange(docked, hostTabs, tabStrip.room((here ? stripNeeded(groups) : hostTabs.length * TAB_MIN_WIDTH) + (add.offsetWidth || 0)));
    var byId = {};
    state.tabs.forEach(function (t) { byId[t.id] = t; });
    var reserved = items.reduce(function (sum, item) { return item.view === 'browser' ? sum : sum + (item.head ? MIX_HEAD_WIDTH : TAB_MIN_WIDTH); }, 0);
    var crowd = crowdedStrip(groups, working, reserved);
    front = spreadGroups(groups, front, crowd, reserved);
    // In a session the strip is the session: its tabs, all showing, and your private ones.
    var session = window.MiaSpaceUI ? window.MiaSpaceUI.sessionGroup() : null;
    if (session !== null) {
      crowd = { hidden: [], folded: [] };
      front = {};
      items = items.filter(function (item) {
        if (item.head || item.view !== 'browser') return false;
        var member = byId[item.tab.id];
        return !!member && (member.groupId === session || member.private);
      });
    }
    var signature = JSON.stringify([session, state.activeId, state.groups, owners, crowd, front, setupGroupPending(groups[setupGroupId]) ? setupGroupId : null, state.tabs.map(function (t) { return [t.id, t.title, t.favicon, tabTypeIcon(t.url), t.groupId, working[t.id] ? working[t.id].botId : '']; })]);
    // A redraw mid-rename would drop what the user is typing; catch up once
    // it ends. The tab strip itself waits out a drag.
    signature += JSON.stringify([docked, items.map(function (item) {
      if (item.view === 'browser' && !item.head) return item.key;
      return item.head ? [item.key, item.section.tabs.length] : [item.key, item.tab.label, item.tab.title, item.tab.active, item.tab.iconHtml, item.tab.iconUrl, item.tab.closable];
    })]);
    if (editingGroupId === null) tabStrip.redraw(signature, function () {
      var previousGroupId = null;
      // Mixed, the other views' tabs sit among the browser's in the order
      // they were opened; a group's tabs stay together.
      items.forEach(function (item) {
        if (item.head || item.view !== 'browser') {
          previousGroupId = null;
          if (item.head) strip.append.apply(strip, tabStrip.section(item.section));
          else strip.append(tabStrip.foreign(item));
          return;
        }
        var t = byId[item.tab.id], index = state.tabs.indexOf(t);
        if (!t) return;
        var tabGroup = groups[t.groupId] || null;
        if (tabGroup && crowd.hidden.indexOf(tabGroup.id) >= 0) return;
        var folded = tabGroup && crowd.folded.indexOf(tabGroup.id) >= 0;
        if (tabGroup && t.groupId !== previousGroupId) strip.append(groupHead(tabGroup, index, folded));
        previousGroupId = t.groupId || null;
        if (tabGroup && (tabGroup.collapsed || folded) && session === null) return;
        if (tabGroup && front[tabGroup.id] && front[tabGroup.id].id !== t.id) return;
        var group = tabStrip.tab({
          id: t.id, label: t.private ? 'Private · ' + t.title : t.title, active: here && t.id === state.activeId,
          iconUrl: t.private ? null : t.favicon, iconHtml: t.private ? PRIVATE_ICON : tabTypeIcon(t.url),
          index: index, groupId: t.groupId || null,
          className: (tabGroup ? 'in-group' : '') + (working[t.id] ? ' bot-working' : '') + (t.private ? ' private' : ''),
        });
        if (tabGroup) {
          paintGroup(group, tabGroup);
          // The active tab in a group is outlined in the group color, so the
          // group's line visibly runs around it.
          if (here && t.id === state.activeId) {
            var ring = document.createElement('span');
            ring.className = 'mia-tab-group-ring';
            group.insertBefore(ring, group.firstChild);
          }
        }
        // The same working dot the chat shows beside a busy bot.
        if (working[t.id]) {
          var dotEl = document.createElement('span');
          dotEl.className = 'chat-task-dot mia-tab-working';
          dotEl.title = (working[t.id].name || 'A bot') + ' is working here';
          group.button.append(dotEl);
        }
        if (tabGroup && front[tabGroup.id] && front[tabGroup.id].others.length) group.insertBefore(botTabsButton(tabGroup, front[tabGroup.id], working), group.closeButton);
        strip.append(group);
      });
      strip.append(add);
      more.groupIds = crowd.hidden;
      more.hidden = !crowd.hidden.length;
      more.title = crowd.hidden.length + ' more group' + (crowd.hidden.length === 1 ? '' : 's');
      more.setAttribute('aria-label', 'Show ' + more.title);
    });
    // A bot that starts working in a tab off-screen brings it into view.
    Object.keys(working).forEach(function (id) {
      if (scrolledToWork[id]) return;
      scrolledToWork[id] = true;
      var node = strip.querySelector('[data-tab-id="' + id + '"]');
      if (node && node.scrollIntoView) node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    });
    Object.keys(scrolledToWork).forEach(function (id) { if (!working[id]) delete scrolledToWork[id]; });
    if (pendingEditGroupId && strip.querySelector('[data-group-id="' + pendingEditGroupId + '"]')) {
      var editId = pendingEditGroupId;
      pendingEditGroupId = null;
      editGroup(editId);
    }
    if (window.MiaBrowserWork) window.MiaBrowserWork.decorateTabs(strip, state);
    renderTabsList(groups, front, working);
    layout();
  }
  // A group opens with the bot that works in it, then the name chip. The
  // group's line starts under the bot and runs along its tabs.
  function groupHead(g, index, folded) {
    var head = document.createElement('span');
    head.className = 'native-browser-group-head' + (g.name ? '' : ' unnamed') + (g.collapsed || folded ? ' collapsed' : '');
    paintGroup(head, g);
    // In a call the bar across the window names the group.
    head.append(groupOwner(g));
    if (!(window.MiaSpaceUI && window.MiaSpaceUI.isSharedGroup(g.id))) head.append(groupChip(g, index, folded));
    return head;
  }
  // When every tab would shrink past readable, idle groups fold to their
  // chip, least recently used first; the group in front and groups a bot is
  // working in stay open. If even the chips don't fit, the oldest go into
  // the » menu. Folding is only how the strip is drawn right now: it is not
  // saved, and groups open again when there is room.
  var TAB_MIN_WIDTH = 96, GROUP_HEAD_WIDTH = 118;
  var groupUsedAt = {};
  var scrolledToWork = {};
  // A bot's group shows one tab in the strip: the one you are looking at,
  // else the one the bot is working in, else the one it worked in last. Its
  // other tabs are a click away in the "+N" list, so a bot that opens ten
  // pages for one task still takes one slot.
  var botLastTab = {};
  function botGroupFronts(groups, working) {
    var members = {};
    state.tabs.forEach(function (t) {
      var g = groups[t.groupId];
      // Mia's groups stack the same way as a bot's.
      if (g) (members[g.id] = members[g.id] || []).push(t);
    });
    var front = {};
    Object.keys(members).forEach(function (id) {
      var list = members[id];
      var busy = list.filter(function (t) { return working[t.id]; });
      if (busy.length) botLastTab[id] = busy[busy.length - 1].id;
      else if (list.some(function (t) { return t.id === state.activeId; })) botLastTab[id] = state.activeId;
      var pick = list.filter(function (t) { return t.id === state.activeId; })[0] || busy[busy.length - 1]
        || list.filter(function (t) { return t.id === botLastTab[id]; })[0] || list[0];
      // A blank tab stays out of the list and its count: "New tab for this
      // bot" already stands for it, and reopens it.
      front[id] = { id: pick.id, others: list.filter(function (t) { return t !== pick && t.url; }).map(function (t) { return t.id; }) };
    });
    Object.keys(botLastTab).forEach(function (id) { if (!members[id]) delete botLastTab[id]; });
    return front;
  }
  function botTabsButton(g, front, working) {
    var more = document.createElement('button');
    more.type = 'button';
    more.className = 'native-browser-bot-tabs';
    paintGroup(more, g);
    more.textContent = '+' + front.others.length;
    var busy = front.others.some(function (id) { return working[id]; });
    if (busy) more.classList.add('working');
    more.title = front.others.length + ' more tab' + (front.others.length === 1 ? '' : 's') + ' in this group';
    more.setAttribute('aria-label', 'Show ' + more.title);
    more.setAttribute('aria-haspopup', 'true');
    more.setAttribute('aria-expanded', String(tabsListGroupId === g.id));
    more.onclick = function (event) {
      event.stopPropagation();
      setTabsList(tabsListGroupId === g.id ? null : g.id);
    };
    return more;
  }
  var MIX_HEAD_WIDTH = 104;
  // What the strip needs with every group open.
  function stripNeeded(groups) {
    var total = 0, seen = {};
    state.tabs.forEach(function (t) {
      var g = groups[t.groupId];
      if (!g) { total += TAB_MIN_WIDTH; return; }
      if (!seen[g.id]) { seen[g.id] = true; total += GROUP_HEAD_WIDTH + (g.collapsed ? 0 : TAB_MIN_WIDTH); }
    });
    return total;
  }
  function crowdedStrip(groups, working, reserved) {
    var now = Date.now();
    var active = state.tabs.filter(function (t) { return t.id === state.activeId; })[0];
    var busy = {};
    if (active && active.groupId) { busy[active.groupId] = true; groupUsedAt[active.groupId] = now; }
    state.tabs.forEach(function (t) { if (working[t.id] && t.groupId) { busy[t.groupId] = true; groupUsedAt[t.groupId] = now; } });
    var counts = {}, ungrouped = 0;
    state.tabs.forEach(function (t) {
      var g = groups[t.groupId];
      if (g) counts[g.id] = 1; else ungrouped += 1;
    });
    var ids = Object.keys(counts);
    ids.forEach(function (id) { if (!groupUsedAt[id]) groupUsedAt[id] = 0; });
    var oldestFirst = ids.slice().sort(function (a, b) { return groupUsedAt[a] - groupUsedAt[b]; });
    var folded = [], hidden = [];
    if (!strip.clientWidth) return { folded: folded, hidden: hidden };
    var width = Math.max(1, strip.clientWidth - (add.offsetWidth || 0) - (reserved || 0));
    var shown = function (id) { return groups[id].collapsed || folded.indexOf(id) >= 0 ? 0 : counts[id]; };
    var needed = function () {
      var total = ungrouped * TAB_MIN_WIDTH;
      ids.forEach(function (id) { if (hidden.indexOf(id) < 0) total += GROUP_HEAD_WIDTH + shown(id) * TAB_MIN_WIDTH; });
      return total;
    };
    oldestFirst.forEach(function (id) {
      if (needed() > width && !busy[id] && !groups[id].collapsed) folded.push(id);
    });
    oldestFirst.forEach(function (id) {
      if (needed() > width && !busy[id]) hidden.push(id);
    });
    return { folded: folded, hidden: hidden };
  }
  // Stacking a group behind "+N" is for a crowded strip. While nothing had
  // to fold and there is room, groups show all their tabs, the most
  // recently used first, each tab at a width its title can be read at.
  var SPREAD_TAB_WIDTH = 150;
  function spreadGroups(groups, front, crowd, reserved) {
    if (crowd.folded.length || crowd.hidden.length || !strip.clientWidth) return front;
    var room = strip.clientWidth - (add.offsetWidth || 0) - (reserved || 0);
    var used = 0, seen = {};
    state.tabs.forEach(function (t) {
      var g = groups[t.groupId];
      if (!g) { used += SPREAD_TAB_WIDTH; return; }
      if (!seen[g.id]) { seen[g.id] = true; used += GROUP_HEAD_WIDTH + (g.collapsed ? 0 : SPREAD_TAB_WIDTH); }
    });
    var spread = {};
    Object.keys(front).forEach(function (id) { spread[id] = front[id]; });
    Object.keys(front).filter(function (id) { return groups[id] && !groups[id].collapsed; })
      .sort(function (a, b) { return (groupUsedAt[b] || 0) - (groupUsedAt[a] || 0); })
      .forEach(function (id) {
        var extra = front[id].others.length * SPREAD_TAB_WIDTH;
        if (used + extra > room) return;
        used += extra;
        delete spread[id];
      });
    return spread;
  }
  // The "+N" list drops down under the bot's tab and draws the bot's other
  // tabs the way the strip draws tabs (page icon, title, working dot, close),
  // stacked under "New tab for this bot". It is the tab's shape mirrored
  // below the tab line, the same width with its feet curving down, so the
  // two read as one folder opened. Like the Downloads menu it sits over a
  // still of the page while it is open.
  var tabsList = document.createElement('div');
  tabsList.className = 'native-browser-bot-tabs-list';
  tabsList.hidden = true;
  var tabsRows = document.createElement('div');
  tabsRows.className = 'native-browser-bot-tabs-rows';
  tabsRows.setAttribute('role', 'menu');
  tabsList.append(tabsRows);
  overlay.append(tabsList);
  var lastTabsList = '';
  function setTabsList(groupId) {
    var token = ++tabsListToken;
    tabsListGroupId = groupId;
    tabsListRequested = !!groupId;
    tabStrip.reset();
    if (!groupId) {
      tabsListOpen = false;
      tabsList.hidden = true;
      lastTabsList = '';
      if (state) render(state);
      hideStill();
      return;
    }
    if (state) render(state);
    showStill().then(function (ready) {
      if (token !== tabsListToken) return;
      if (!ready) { if (tabsListRequested) setTabsList(groupId); return; }
      tabsListOpen = true;
      lastTabsList = '';
      if (state) render(state);
    });
  }
  function renderTabsList(groups, front, working) {
    var g = tabsListGroupId && groups[tabsListGroupId];
    var info = g && front[g.id];
    if (tabsListGroupId && (!info || !info.others.length)) { setTabsList(null); return; }
    if (!tabsListOpen || !info) return;
    var byId = {};
    state.tabs.forEach(function (t) { byId[t.id] = t; });
    var anchor = strip.querySelector('[data-tab-id="' + info.id + '"]');
    var screenRect = screen.getBoundingClientRect();
    var anchorRect = anchor ? anchor.getBoundingClientRect() : { left: screenRect.left + 8, bottom: screenRect.top };
    var width = Math.max(180, Math.round(anchorRect.width || 220));
    tabsList.style.width = width + 'px';
    tabsList.style.left = Math.round(Math.max(screenRect.left + 12, Math.min(anchorRect.left, screenRect.right - width - 12))) + 'px';
    // Up 2px, onto the group's line, so the list's feet curve down from the
    // same line the tab's feet curve up from.
    tabsList.style.top = Math.round(anchorRect.bottom - 2) + 'px';
    tabsRows.style.maxHeight = Math.max(120, Math.round(screenRect.bottom - anchorRect.bottom - 12)) + 'px';
    paintGroup(tabsList, g);
    var key = JSON.stringify([g.id, info.others.map(function (id) { var t = byId[id]; return [id, t.title, t.favicon, tabTypeIcon(t.url), !!working[id]]; })]);
    tabsList.hidden = false;
    if (key === lastTabsList) return;
    lastTabsList = key;
    tabsRows.replaceChildren();
    // New tab sits on top, so it never ends up below a long list.
    var add = document.createElement('button');
    add.type = 'button'; add.setAttribute('role', 'menuitem');
    add.className = 'native-browser-bot-tabs-new';
    add.textContent = g.botId ? '+  New tab for this bot' : '+  New tab';
    add.onclick = function () { var id = g.id; setTabsList(null); command('groupNewTab', { groupId: id }); };
    tabsRows.append(add);
    info.others.forEach(function (id) {
      var t = byId[id];
      var row = document.createElement('div');
      row.className = 'native-browser-bot-tabs-row' + (working[id] ? ' bot-working' : '');
      var button = document.createElement('button');
      button.type = 'button'; button.setAttribute('role', 'menuitem');
      button.title = t.title || 'New tab';
      var icon = window.MiaTabStrip.icon({ iconUrl: t.favicon, iconHtml: tabTypeIcon(t.url) });
      if (icon) button.append(icon);
      var label = document.createElement('span');
      label.className = 'mia-tab-label'; label.textContent = t.title || 'New tab';
      button.append(label);
      if (working[id]) {
        var dotEl = document.createElement('span');
        dotEl.className = 'chat-task-dot mia-tab-working';
        dotEl.title = (working[id].name || 'A bot') + ' is working here';
        button.append(dotEl);
      }
      button.onclick = function () { setTabsList(null); command('select', { id: id }); };
      var close = document.createElement('button');
      close.type = 'button'; close.textContent = '×'; close.className = 'mia-tab-close';
      close.setAttribute('aria-label', 'Close tab ' + (t.title || 'New tab'));
      close.onclick = function (event) { event.stopPropagation(); command('close', { id: id }); };
      row.append(button, close);
      tabsRows.append(row);
    });
  }
  // A click anywhere else, or Escape, closes the list.
  document.addEventListener('mousedown', function (event) {
    if (!tabsListGroupId || tabsList.contains(event.target) || (event.target.closest && event.target.closest('.native-browser-bot-tabs'))) return;
    setTabsList(null);
  }, true);
  document.addEventListener('keydown', function (event) {
    if (event.key === 'Escape' && tabsListGroupId) setTabsList(null);
  });
  // A group's label sits before its tabs. Click collapses or expands it;
  // right-click opens the group menu; dropping a tab on it joins the group.
  // The page last in front, or its last tab if none has been this session.
  function latestGroupTab(tabs, groupId) {
    return tabs.filter(function (t) { return t.groupId === groupId; }).reduce(function (latest, t) {
      return !latest || (t.lastActiveAt || 0) >= (latest.lastActiveAt || 0) ? t : latest;
    }, null);
  }
  var PRIVATE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"></rect><path d="M8 11V8a4 4 0 0 1 8 0v3"></path></svg>';
  function groupChip(g, index, folded) {
    var chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'native-browser-group' + (g.name ? '' : ' unnamed') + (g.collapsed || folded ? ' collapsed' : '');
    paintGroup(chip, g);
    chip.setAttribute('data-group-id', g.id);
    chip.setAttribute('aria-expanded', String(!g.collapsed));
    chip.title = (g.name || 'Unnamed group') + (g.collapsed ? ' (collapsed)' : folded ? ' (folded to make room)' : '');
    chip.textContent = g.name;
    chip.onclick = function () {
      // A group already in front folds or unfolds. Otherwise the chip opens
      // the group's latest page, from any view.
      var inFront = docked === 'browser' && !folded && state.tabs.some(function (t) { return t.groupId === g.id && t.id === state.activeId; });
      if (inFront) { command('groupUpdate', { groupId: g.id, collapsed: !g.collapsed }); return; }
      var latest = latestGroupTab(state.tabs, g.id);
      if (!latest) command('groupUpdate', { groupId: g.id, collapsed: !g.collapsed });
      else if (docked !== 'browser') window.MiaTabStrip.mix.open('browser', latest.id);
      else command('select', { id: latest.id });
    };
    chip.addEventListener('contextmenu', function (event) {
      event.preventDefault();
      command('groupMenu', { groupId: g.id });
    });
    chip.addEventListener('dragover', function (event) {
      if (tabStrip.dragging() === null) return;
      event.preventDefault();
      chip.classList.add('drop-target');
    });
    chip.addEventListener('dragleave', function () { chip.classList.remove('drop-target'); });
    chip.addEventListener('drop', function (event) {
      event.preventDefault();
      chip.classList.remove('drop-target');
      if (tabStrip.dragging() !== null) command('move', { id: tabStrip.dragging(), index: index, groupId: g.id });
    });
    return chip;
  }
  // The group's owner leads its chip: the bot's mote, or Mia's
  // mark while Mia handles it. Click to choose the bot.
  // Hovering the bot shows its name in a label under it. The label sits in
  // the overlay because the tab strip clips anything that leaves it.
  var nameTip = document.createElement('div');
  nameTip.className = 'native-browser-name-tip'; nameTip.hidden = true;
  nameTip.setAttribute('aria-hidden', 'true');
  overlay.append(nameTip);
  function showNameOnHover(el, name) {
    el.addEventListener('mouseenter', function () {
      var rect = el.getBoundingClientRect();
      nameTip.textContent = name;
      nameTip.style.left = Math.round(rect.left + rect.width / 2) + 'px';
      nameTip.style.top = Math.round(rect.bottom + 4) + 'px';
      nameTip.hidden = false;
    });
    var hide = function () { nameTip.hidden = true; };
    el.addEventListener('mouseleave', hide);
    el.addEventListener('mousedown', hide);
  }
  function groupOwner(g) {
    var agents = window.miaBrowserAgents;
    var owner = document.createElement('button');
    owner.type = 'button';
    owner.className = 'native-browser-group-owner';
    paintGroup(owner, g);
    var settingUp = setupGroupPending(g);
    var name = settingUp ? 'New Bot' : agents && g.botId ? agents.name(g.botId) : '';
    var mote = settingUp ? agents.setupMoteHtml() : agents && g.botId ? agents.moteHtml(g.botId) : '';
    if (mote) owner.innerHTML = mote;
    else { owner.classList.add('mia'); owner.innerHTML = '<img src="assets/favicon.svg" alt="">'; }
    owner.setAttribute('aria-label', name ? name + ' works in this group. Click to change.' : 'Mia works in this group. Click to choose a bot.');
    showNameOnHover(owner, name || 'Mia');
    owner.onclick = function (event) {
      event.stopPropagation();
      chooseGroupBot(g);
    };
    return owner;
  }
  // A group is drawn in its owner's color: the bot's own color, the New Bot
  // pink while "+ New bot" setup runs, and black while Mia handles it.
  var setupGroupId = null;
  function setupGroupPending(g) {
    var agents = window.miaBrowserAgents;
    return Boolean(g && g.id === setupGroupId && !g.botId && agents && agents.setupPending && agents.setupPending());
  }
  function paintGroup(node, g) {
    var agents = window.miaBrowserAgents;
    var color = setupGroupPending(g) ? agents.setupColor()
      : g.botId && agents && agents.groupColor ? agents.groupColor(g.botId) : '';
    node.setAttribute('data-group-color', color ? g.color : 'mia');
    if (color) node.style.setProperty('--tab-group-color', color);
    else node.style.removeProperty('--tab-group-color');
  }
  // "+ New bot" in a group's bot menu: a new tab in a new group, then the
  // "create a bot" chat, and the bot it creates takes that group.
  function newBotGroup() {
    var agents = window.miaBrowserAgents;
    if (!agents || !agents.startBotSetup) return;
    return command('new').then(function (next) {
      var tabId = next && next.activeId;
      if (!tabId) return;
      return command('groupCreate', { id: tabId, name: '' }).then(function (after) {
        var tab = after && (after.tabs || []).find(function (item) { return item.id === tabId; });
        var groupId = tab && tab.groupId;
        if (!groupId) return;
        setupGroupId = groupId;
        agents.startBotSetup(function (bot) {
          setupGroupId = null;
          command('groupAssignBot', { groupId: groupId, bot: bot });
        });
        render(state);
      });
    });
  }
  function chooseGroupBot(g) {
    var agents = window.miaBrowserAgents;
    var list = agents && agents.menuBots ? agents.menuBots() : Promise.resolve({ bots: agents ? agents.bots() : [] });
    var busy = agents && g.botId && agents.isRunning && agents.isRunning(g.botId)
      ? { botId: g.botId, name: agents.name(g.botId) } : null;
    list.catch(function () { return { bots: agents ? agents.bots() : [] }; }).then(function (menu) {
      command('groupBotMenu', { groupId: g.id, bots: menu.bots, miaIcon: menu.miaIcon || '', busy: busy });
    });
  }
  function editGroup(groupId) {
    var g = (state.groups || []).find(function (item) { return item.id === groupId; });
    var chip = strip.querySelector('[data-group-id="' + groupId + '"]');
    if (!g || !chip) return;
    editingGroupId = groupId;
    var field = document.createElement('input');
    field.type = 'text'; field.className = 'native-browser-group-name';
    field.value = g.name; field.maxLength = 80;
    field.placeholder = 'Name this group';
    field.setAttribute('aria-label', 'Group name');
    paintGroup(field, g);
    var done = false;
    function finish(save) {
      if (done) return;
      done = true;
      editingGroupId = null;
      tabStrip.reset();
      if (save) command('groupUpdate', { groupId: groupId, name: field.value });
      else render(state);
    }
    field.addEventListener('keydown', function (event) {
      if (event.key === 'Enter') { event.preventDefault(); finish(true); }
      if (event.key === 'Escape') { event.preventDefault(); finish(false); }
    });
    field.addEventListener('blur', function () { finish(true); });
    chip.replaceWith(field);
    field.focus(); field.select();
  }
  function formatBytes(bytes) {
    if (!bytes) return '';
    var units = ['B', 'KB', 'MB', 'GB'];
    var index = 0;
    while (bytes >= 1024 && index < units.length - 1) { bytes /= 1024; index++; }
    return (index ? bytes.toFixed(1) : String(bytes)) + ' ' + units[index];
  }
  var downloadsSearch = document.getElementById('localBrowserDownloadsSearch');
  var DOWNLOAD_KINDS = {
    sheet: ['xlsx', 'xls', 'csv', 'numbers', 'ods'], doc: ['doc', 'docx', 'pages', 'rtf', 'txt', 'md', 'odt'],
    pdf: ['pdf'], slides: ['ppt', 'pptx', 'key', 'odp'], image: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'heic', 'avif'],
    archive: ['zip', 'gz', 'tgz', 'rar', '7z', 'dmg', 'tar'], media: ['mp4', 'mov', 'mp3', 'wav', 'm4a', 'webm'],
  };
  function downloadKind(filename) {
    var ext = (String(filename || '').match(/\.([a-z0-9]{1,8})$/i) || [])[1];
    ext = ext ? ext.toLowerCase() : '';
    var kind = Object.keys(DOWNLOAD_KINDS).find(function (key) { return DOWNLOAD_KINDS[key].indexOf(ext) >= 0; });
    return { kind: kind || 'file', ext: ext.slice(0, 4) };
  }
  function downloadHost(item) {
    try { return new URL(item.url).hostname.replace(/^www\./, ''); } catch (_) { return ''; }
  }
  function downloadMeta(item) {
    var parts = [];
    if (item.state === 'progressing') {
      parts.push(item.total ? formatBytes(item.received) + ' of ' + formatBytes(item.total) : formatBytes(item.received));
    } else if (item.state === 'completed') {
      if (!item.exists) parts.push('Moved or deleted');
      if (item.total || item.received) parts.push(formatBytes(item.total || item.received));
    } else {
      parts.push(item.state === 'cancelled' ? 'Cancelled' : 'Failed');
    }
    var host = downloadHost(item);
    if (host) parts.push(host);
    return parts.join(' · ');
  }
  function downloadDay(timestamp) {
    if (!timestamp) return 'Earlier';
    var day = new Date(timestamp); day.setHours(0, 0, 0, 0);
    var today = new Date(); today.setHours(0, 0, 0, 0);
    var diff = Math.round((today - day) / 86400000);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Yesterday';
    return day.toLocaleDateString(undefined, day.getFullYear() === today.getFullYear()
      ? { weekday: 'short', month: 'short', day: 'numeric' }
      : { month: 'short', day: 'numeric', year: 'numeric' });
  }
  var DOWNLOAD_ICONS = {
    link: '<path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1"></path><path d="M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"></path>',
    copied: '<path d="m5 12.5 4.5 4.5L19 7.5"></path>',
    folder: '<path d="M3.5 7.5A1.5 1.5 0 0 1 5 6h4l2 2h8a1.5 1.5 0 0 1 1.5 1.5v8A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5z"></path>',
    remove: '<path d="M7 7l10 10M17 7 7 17"></path>',
  };
  function downloadIconButton(icon, label, onClick) {
    var button = document.createElement('button');
    button.type = 'button'; button.className = 'local-browser-downloads-icon-btn';
    button.title = label; button.setAttribute('aria-label', label);
    button.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true">' + DOWNLOAD_ICONS[icon] + '</svg>';
    button.onclick = onClick;
    return button;
  }
  function downloadRow(item) {
    var row = document.createElement('li');
    row.className = 'local-browser-download';
    row.setAttribute('data-state', item.state);
    var type = downloadKind(item.filename);
    var icon = document.createElement('span');
    icon.className = 'local-browser-download-icon';
    icon.setAttribute('data-kind', type.kind);
    icon.setAttribute('aria-hidden', 'true');
    icon.textContent = type.ext || 'file';
    var text = document.createElement('div');
    text.className = 'local-browser-download-text';
    var safety = item.safety && item.safety.verdict;
    var openable = item.state === 'completed' && item.exists && safety !== 'blocked';
    var name = document.createElement(openable ? 'button' : 'span');
    name.className = 'local-browser-download-name' + (item.state === 'completed' && !item.exists ? ' missing' : '');
    name.textContent = item.filename; name.title = item.path || item.filename;
    if (openable) {
      name.type = 'button';
      name.setAttribute('aria-label', 'Open ' + item.filename);
      name.onclick = function () { command('downloadOpen', { id: item.id }); };
    }
    var meta = document.createElement('span');
    meta.className = 'local-browser-download-meta';
    meta.textContent = downloadMeta(item);
    text.append(name, meta);
    // The safety check on a finished file: a program, or a file that is not
    // what its name says, is flagged here before anyone opens it.
    if (item.exists && (safety === 'review' || safety === 'blocked')) {
      var warning = document.createElement('span');
      warning.className = 'local-browser-download-warning';
      warning.setAttribute('data-verdict', safety);
      warning.textContent = (safety === 'blocked' ? 'Blocked. ' : 'Check before opening. ') + (item.safety.reason || '');
      text.append(warning);
    }
    if (item.state === 'progressing') {
      var bar = document.createElement('span');
      bar.className = 'local-browser-download-progress';
      var fill = document.createElement('span');
      fill.style.width = item.total ? Math.min(100, Math.round(item.received / item.total * 100)) + '%' : '35%';
      if (!item.total) bar.classList.add('indeterminate');
      bar.append(fill);
      text.append(bar);
    }
    var actions = document.createElement('div');
    actions.className = 'local-browser-download-actions';
    if (item.url) {
      var copy = downloadIconButton('link', 'Copy download link', function () {
        Promise.resolve(navigator.clipboard && navigator.clipboard.writeText(item.url)).then(function () {
          copy.querySelector('svg').innerHTML = DOWNLOAD_ICONS.copied;
          copy.title = 'Copied';
          setTimeout(function () { copy.querySelector('svg').innerHTML = DOWNLOAD_ICONS.link; copy.title = 'Copy download link'; }, 1200);
        }).catch(function () {});
      });
      actions.append(copy);
    }
    if (openable) actions.append(downloadIconButton('folder', 'Show in Finder', function () { command('downloadShow', { id: item.id }); }));
    actions.append(item.state === 'progressing'
      ? downloadIconButton('remove', 'Cancel download', function () { command('downloadCancel', { id: item.id }); })
      : downloadIconButton('remove', 'Remove from list', function () { command('downloadRemove', { id: item.id }); }));
    row.append(icon, text, actions);
    return row;
  }
  function renderDownloads() {
    var items = Array.isArray(state.downloads) ? state.downloads : [];
    downloadsBtn.setAttribute('data-active', String(items.some(function (item) { return item.state === 'progressing'; })));
    var query = downloadsSearch.value.trim().toLowerCase();
    var signature = JSON.stringify([items, query]);
    if (signature === lastDownloads) return;
    lastDownloads = signature;
    var shown = query ? items.filter(function (item) {
      return (String(item.filename || '') + ' ' + downloadHost(item)).toLowerCase().indexOf(query) >= 0;
    }) : items;
    downloadsList.replaceChildren();
    downloadsEmpty.hidden = shown.length > 0;
    downloadsEmpty.textContent = items.length ? 'No downloads match your search.' : "Files you download in Mia's browser appear here.";
    downloadsClear.disabled = !items.some(function (item) { return item.state !== 'progressing'; });
    var group = null;
    var label = '';
    shown.forEach(function (item) {
      var day = downloadDay(item.startedAt);
      if (!group || day !== label) {
        label = day;
        var heading = document.createElement('h3');
        heading.className = 'local-browser-downloads-day';
        heading.textContent = day;
        group = document.createElement('ul');
        group.className = 'local-browser-downloads-group';
        group.setAttribute('aria-label', day);
        downloadsList.append(heading, group);
      }
      group.append(downloadRow(item));
    });
  }
  // The call bar's Invite and More lists hang over the page, which draws above
  // any HTML, so a still of the page stands in while one is open.
  var callMenuCovered = false, callMenuRequested = false, callMenuToken = 0;
  function coverPage(next) {
    var token = ++callMenuToken;
    callMenuRequested = next;
    if (!next) { callMenuCovered = false; layout(); hideStill(); return; }
    if (!open) return;
    showStill().then(function (ready) {
      if (token !== callMenuToken || !ready) return;
      callMenuCovered = true;
      layout();
    });
  }
  // The browser's first-run tips throw their arrow from over the page, so a
  // still of the page stands in while they show, as for the call's menus.
  var tipsCovered = false, tipsRequested = false, tipsToken = 0;
  function coverForTips(next) {
    var token = ++tipsToken;
    tipsRequested = next;
    if (!next) { if (tipsCovered) { tipsCovered = false; layout(); hideStill(); } return; }
    if (!open) return;
    showStill().then(function (ready) {
      if (token !== tipsToken || !ready) return;
      tipsCovered = true;
      layout();
    });
  }
  var snapshot = document.getElementById('localBrowserSnapshot');
  var downloadsToken = 0;
  var snapshotTimer = null;
  function pageShowing() {
    var tab = selected();
    return Boolean(open && !overlay.hidden && tab && tab.url && !tab.error);
  }
  var stillGeneration = 0;
  var stillPage = '';
  var stillPending = null;
  var suggestRequested = false;
  var downloadsRequested = false;
  var tabsListRequested = false;
  var tabsListOpen = false;
  var tabsListToken = 0;
  var tabsListGroupId = null;
  function stillPageKey() {
    var tab = selected();
    return JSON.stringify([open, overlay.hidden, tab && tab.id, tab && tab.url,
      tab && tab.loading, tab && tab.error, tab && tab.timing]);
  }
  function discardStill() {
    ++stillGeneration;
    stillPending = null;
    clearTimeout(snapshotTimer);
    snapshot.hidden = true;
    snapshot.removeAttribute('src');
  }
  function syncStillPage() {
    var key = stillPageKey();
    if (key === stillPage) return;
    stillPage = key;
    discardStill();
  }
  function showStill() {
    clearTimeout(snapshotTimer);
    syncStillPage();
    if (!snapshot.hidden && (suggestCovered || downloadsOpen || tabsListOpen || followMenuOpen || callMenuCovered || tipsCovered)) return Promise.resolve(true);
    if (!suggestCovered && !downloadsOpen && !tabsListOpen && !followMenuOpen && !callMenuCovered && !tipsCovered) { snapshot.hidden = true; snapshot.removeAttribute('src'); }
    if (stillPending) return stillPending;
    if (!pageShowing()) return Promise.resolve(true);
    var generation = stillGeneration;
    var key = stillPage;
    function current() {
      return generation === stillGeneration && key === stillPageKey() &&
        (suggestRequested || downloadsRequested || tabsListRequested || followMenuRequested || callMenuRequested || tipsRequested);
    }
    var pending = command('snapshot').then(function (result) {
      if (!current()) return false;
      if (!result || !(result.dataUrl || result.panes)) return true;
      return (result.panes ? paneStill(result.panes) : Promise.resolve(result.dataUrl)).then(function (dataUrl) {
        if (!current()) return false;
        if (!dataUrl) return true;
        // Decode away from the displayed image: a dismissed capture must not
        // mutate its source or become visible after a later page takes over.
        var image = new Image();
        image.src = dataUrl;
        return image.decode().then(function () {
          if (!current()) return false;
          snapshot.src = dataUrl;
          snapshot.hidden = false;
          return true;
        });
      });
    }).catch(function () { return current(); });
    stillPending = pending;
    pending.then(function () { if (stillPending === pending) stillPending = null; });
    return pending;
  }
  // Split view sends a still of each pane; they are drawn into one picture
  // where the panes are, over the gap color.
  function paneStill(panes) {
    var box = screen.getBoundingClientRect(), scale = window.devicePixelRatio || 1;
    var canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(box.width * scale));
    canvas.height = Math.max(1, Math.round(box.height * scale));
    var context = canvas.getContext('2d');
    context.fillStyle = getComputedStyle(screen).backgroundColor || '#ededeb';
    context.fillRect(0, 0, canvas.width, canvas.height);
    return Promise.all(panes.map(function (pane) {
      var image = new Image();
      image.src = pane.dataUrl;
      return image.decode().then(function () {
        context.drawImage(image, pane.rect.x * scale, pane.rect.y * scale, pane.rect.width * scale, pane.rect.height * scale);
      }).catch(function () {});
    })).then(function () { return canvas.toDataURL('image/jpeg', 0.85); }, function () { return ''; });
  }
  function hideStill() {
    if (downloadsRequested || suggestRequested || tabsListRequested || followMenuRequested || callMenuRequested || tipsRequested) return;
    // Invalidate capture/decode immediately, even before either menu has
    // committed its cover. Keep only an already visible still for the
    // native view's short return transition; a reopen always captures anew.
    ++stillGeneration;
    stillPending = null;
    clearTimeout(snapshotTimer);
    snapshotTimer = setTimeout(function () {
      snapshot.hidden = true;
      snapshot.removeAttribute('src');
    }, 150);
  }
  var suggestToken = 0;
  function setSuggestCover(next) {
    var token = ++suggestToken;
    suggestRequested = next;
    if (!next) {
      suggestCovered = false;
      layout();
      hideStill();
      return;
    }
    if (suggestCovered) return;
    showStill().then(function (ready) {
      if (token !== suggestToken) return;
      if (!ready) { if (suggestRequested) setSuggestCover(true); return; }
      suggestCovered = true;
      layout();
    });
  }
  function setDownloadsOpen(next) {
    var token = ++downloadsToken;
    downloadsRequested = next;
    if (!next) {
      downloadsOpen = false;
      downloadsView.hidden = true;
      downloadsBtn.setAttribute('aria-expanded', 'false');
      if (downloadsSearch.value) downloadsSearch.value = '';
      layout();
      hideStill();
      return Promise.resolve();
    }
    return showStill().then(function (ready) {
      if (token !== downloadsToken) return;
      if (!ready) return downloadsRequested ? setDownloadsOpen(true) : undefined;
      var screenRect = screen.getBoundingClientRect();
      var buttonRect = downloadsBtn.getBoundingClientRect();
      downloadsView.style.setProperty('--downloads-right', Math.max(8, Math.round(screenRect.right - buttonRect.right)) + 'px');
      downloadsOpen = true;
      downloadsView.hidden = false;
      downloadsBtn.setAttribute('aria-expanded', 'true');
      lastDownloads = ''; renderDownloads();
      layout();
      downloadsSearch.focus({ preventScroll: true });
    });
  }
  // Like a menu: a click anywhere else closes it.
  document.addEventListener('mousedown', function (event) {
    if (!downloadsOpen || downloadsView.contains(event.target) || downloadsBtn.contains(event.target)) return;
    setDownloadsOpen(false);
  }, true);
  downloadsBtn.addEventListener('click', function () { setDownloadsOpen(!downloadsOpen); });
  document.getElementById('localBrowserDownloadsClose').addEventListener('click', function () { setDownloadsOpen(false); });
  downloadsClear.addEventListener('click', function () { command('downloadsClear'); });
  downloadsSearch.addEventListener('input', renderDownloads);
  downloadsView.addEventListener('keydown', function (event) {
    if (event.key !== 'Escape') return;
    setDownloadsOpen(false);
    downloadsBtn.focus({ preventScroll: true });
  });
  new ResizeObserver(layout).observe(screen);
  // Dialogs are added to the body directly.
  new MutationObserver(layout).observe(document.body, { attributes: true, attributeFilter: ['class'], childList: true });
  function syncNativeTheme() {
    render(state);
    return command('theme', { dark: developerModeEnabled() });
  }
  new MutationObserver(syncNativeTheme).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  window.addEventListener('resize', function () { layout(); if (state) render(state); });
  bridge.onState(render);
  // A group named after its bot follows the bot's new name. A name the person
  // gave the group themself stays.
  function followBotRenames() {
    var agents = window.miaBrowserAgents;
    if (!agents || !state) return;
    (state.groups || []).forEach(function (g) {
      if (!g.botId) return;
      var name = agents.name(g.botId), seen = botNamesSeen[g.botId];
      if (name && seen && name !== seen && g.name === seen) command('groupUpdate', { groupId: g.id, name: name });
      if (name) botNamesSeen[g.botId] = name;
    });
  }
  window.addEventListener('mia-bots-changed', function () { followBotRenames(); render(state); });
  bridge.onFocus(focusLocation);
  if (bridge.onLayoutRequest) bridge.onLayoutRequest(function () { lastLayout = ''; layout(); });
  if (bridge.onGroupBot) bridge.onGroupBot(function (payload) {
    var agents = window.miaBrowserAgents;
    if (!payload) return;
    if (payload.action === 'stop' && agents && agents.stopQuietly) agents.stopQuietly(payload.botId);
    if (payload.action === 'new-bot') newBotGroup();
    // The person clicked into the page while a bot is acting on it: take it
    // over. Only a live command counts (not the grace the control bar keeps
    // between steps), so a click while the bot thinks never stops its reply.
    if (payload.action === 'page-click') {
      var tab = selected();
      if (tab && tab.id === payload.tabId && tab.botActivity && !botControl.hidden && botControl.getAttribute('data-bot-id')) takeOver.onclick();
    }
    if (payload.action === 'choose') {
      var g = (state.groups || []).find(function (item) { return item.id === payload.groupId; });
      if (g) chooseGroupBot(g);
    }
  });
  if (bridge.onGroupEdit) bridge.onGroupEdit(function (payload) {
    // The new group's chip may arrive with the next state; render() retries.
    pendingEditGroupId = payload && payload.groupId || null;
    if (pendingEditGroupId) command('state');
  });
  bridge.onFind(function () { findBar.hidden = false; findInput.focus(); findInput.select(); layout(); });
  bridge.onFindResult(function (result) { findResult.textContent = result.activeMatchOrdinal + ' / ' + result.matches; });
  findInput.addEventListener('input', function () { command('find', { value: findInput.value }); });
  findInput.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') closeFind();
    if (event.key === 'Enter') { event.preventDefault(); command('find', { value: findInput.value, next: true, forward: !event.shiftKey }); }
  });
  input.addEventListener('keydown', function (event) {
    if (event.key === 'Escape') { input.value = selected() && selected().url || ''; input.blur(); }
  });
  window.miaNativeBrowser = {
    refresh: function () { render(state); },
    // The AI mode stage takes the page (a rectangle), hides it (false) or
    // gives it back to the app (null).
    stage: function (rect) {
      staged = rect === undefined ? null : rect;
      lastLayout = '';
      if (staged === null && !open) {
        bridge.command({ action: 'layout', visible: false, panelOpen: false,
          bounds: { x: 0, y: 0, width: 0, height: 0 } }).catch(function () {});
        return;
      }
      layout();
    },
    // The shared call's follow controls, and the still under its menus.
    callFollow: callFollow,
    coverPage: coverPage,
    coverForTips: coverForTips,
    // Counts only (feedback report); never URLs or titles.
    counts: function () { return { tabs: (state.tabs || []).length, groups: (state.groups || []).length }; },
    render: function (visible) {
      var opening = visible && !open;
      open = visible;
      if (!visible) {
        setSuggestCover(false);
        setDownloadsOpen(false);
        discardStill();
        // The native WebContentsView sits above the HTML renderer. Hiding the
        // overlay first can prevent a deferred animation-frame layout from
        // running, leaving the last browser pixels over chat. Hide the native
        // surface immediately and invalidate the cached layout for reopen.
        lastLayout = '';
        if (staged) { layout(); return; }
        bridge.command({ action: 'layout', visible: false, panelOpen: false,
          bounds: { x: 0, y: 0, width: 0, height: 0 } }).catch(function () {});
        return;
      }
      render(state);
      if (opening) {
        if (!state.tabs.length) command('new');
        if (!selected() || !selected().url) focusLocation();
      }
    },
    // From the chat or Automations, the bar opens what you typed in a new
    // browser tab rather than replacing the page you left there.
    navigate: function (value) {
      input.blur();
      if (docked !== 'browser') {
        window.MiaTabStrip.mix.open('browser');
        command('new').then(function () { return command('navigate', { value: value }); });
        return true;
      }
      setDownloadsOpen(false); command('navigate', { value: value }); return true;
    },
    openTab: function (value) {
      input.blur();
      return command('new').then(function () { return command('navigate', { value: value }); });
    },
    action: function (action) {
      command(action === 'reload' && selected() && selected().loading ? 'stop' : action);
    },
    // The page the user is looking at, for the chat to attach as context.
    // Only while the browser panel is open and showing a web page.
    currentPage: function () {
      var tab = open && selected();
      if (!tab || !/^https?:\/\//i.test(tab.url || '')) return null;
      return { url: tab.url, title: tab.title || '' };
    },
    // While address-bar suggestions are open, a still of the page stands in
    // for the live view so the list can draw over it.
    coverForSuggestions: function (covered) { setSuggestCover(covered === true); },
    menuAction: function (key) {
      if (key === 't') command('new').then(focusLocation);
      else if (key === 'l') focusLocation();
    },
  };
  syncNativeTheme().then(function () { return command('state'); });
})();
