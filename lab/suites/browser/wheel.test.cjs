const test = require('node:test');
const assert = require('node:assert/strict');
const { dispatchWheel } = require('../../../macos/src/display-wheel.cjs');
function surface() {
  const events = [];
  const contents = (name) => ({
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    sendInputEvent: (e) => events.push([name, e]),
  });
  const view = (name, x, visible = true) => ({
    getVisible: () => visible,
    getBounds: () => ({ x, y: 75, width: 300, height: 400 }),
    webContents: contents(name),
  });
  const win = {
    isDestroyed: () => false,
    isFocused: () => true,
    isMinimized: () => false,
    getContentBounds: () => ({ x: 10, y: 20, width: 1200, height: 800 }),
    webContents: contents('sidebar'),
    contentView: { children: [view('left', 200), view('right', 500), view('hidden', 200, false)] },
  };
  return { win, events };
}
test('one trackpad event preserves both axes, small motion, large motion, and direction', () => {
  const { win, events } = surface();
  for (const dy of [7, 180, -180, -7]) {
    assert.equal(dispatchWheel(win, { x: 220, y: 110, dx: 2, dy }), true);
    assert.deepEqual(events.at(-1), ['left', { type: 'mouseWheel', x: 10, y: 15, deltaX: -2, deltaY: -dy }]);
  }
  assert.equal(events.length, 4);
});
test('route by current bounds across panes and sidebar, never a hidden view', () => {
  const { win, events } = surface();
  for (const x of [209, 210, 509, 510, 810]) dispatchWheel(win, { x, y: 180, dx: 0, dy: 90 });
  assert.deepEqual(
    events.map((e) => e[0]),
    ['sidebar', 'left', 'left', 'right', 'sidebar'],
  );
});
test('ignore stale, invalid, unfocused and out-of-window events', () => {
  const { win, events } = surface(),
    event = { x: 220, y: 120, dx: 1, dy: 12 };
  for (const change of [{ x: -1 }, { x: 1210 }, { dy: NaN }, { dy: 8192 }, { x: 1.5 }, { y: 1000 }])
    assert.equal(dispatchWheel(win, { ...event, ...change }), false);
  win.contentView.children[0].webContents.isLoadingMainFrame = () => true;
  assert.equal(dispatchWheel(win, event), false);
  win.isFocused = () => false;
  assert.equal(dispatchWheel(win, { ...event, x: 60 }), false);
  assert.equal(events.length, 0);
});

test('disconnect removes keyboard listeners before reconnect', async () => {
  const { getEventListeners } = require('node:events');
  const { installKeyboard } = await import('./keyboard.js');
  const canvas = new EventTarget();
  global.window = new EventTarget();
  try {
    for (let i = 0; i < 10; i++) {
      const cleanup = installKeyboard({}, canvas);
      assert.equal(getEventListeners(window, 'blur').length, 1);
      cleanup();
      assert.equal(getEventListeners(window, 'blur').length, 0);
      for (const event of ['blur', 'keydown', 'keyup'])
        assert.equal(getEventListeners(canvas, event).length, 0);
    }
  } finally {
    delete global.window;
  }
});

test('fit the real browser window to each pane without tab emulation', () => {
  const { resizeBrowser } = require('../../../macos/src/display-wheel.cjs');
  const bounds = [];
  const win = { isDestroyed: () => false, setBounds: (b) => bounds.push(b) };
  for (const width of [753, 1090, 1436, 753]) resizeBrowser(win, { width, height: 855 });
  for (const width of [0, -1, 1.2, Infinity, '900']) resizeBrowser(win, { width, height: 855 });
  assert.deepEqual(
    bounds,
    [753, 1090, 1436, 753].map((width) => ({ x: 0, y: 0, width, height: 855 })),
  );
  resizeBrowser(win, { width: 9999, height: 9999 });
  assert.deepEqual(bounds.at(-1), { x: 0, y: 0, width: 1920, height: 1200 });
});
