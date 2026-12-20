'use strict';
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

// Coordinates arrive in X display pixels. Hit-test the native views on each
// event so split panes, the tab bar and the Mia sidebars keep their own scroll.
function dispatchWheel(win, event) {
  if (!event || win.isDestroyed() || win.isMinimized() || !win.isFocused()) return false;
  const { x, y, dx, dy } = event;
  if (
    ![x, y].every(Number.isSafeInteger) ||
    ![dx, dy].every(Number.isFinite) ||
    Math.abs(dx) > 4096 ||
    Math.abs(dy) > 4096
  )
    return false;
  const bounds = win.getContentBounds();
  let left = x - bounds.x,
    top = y - bounds.y;
  if (left < 0 || top < 0 || left >= bounds.width || top >= bounds.height) return false;
  let target = win.webContents;
  for (const view of [...win.contentView.children].reverse()) {
    if (!view.getVisible()) continue;
    const box = view.getBounds();
    if (left < box.x || top < box.y || left >= box.x + box.width || top >= box.y + box.height) continue;
    target = view.webContents;
    left -= box.x;
    top -= box.y;
    break;
  }
  if (!target || target.isDestroyed() || target.isLoadingMainFrame()) return false;
  target.sendInputEvent({ type: 'mouseWheel', x: left, y: top, deltaX: -dx, deltaY: -dy });
  return true;
}

function resizeBrowser(win, { width, height }) {
  if (win.isDestroyed() || ![width, height].every((v) => Number.isSafeInteger(v) && v > 0)) return;
  // Resize the shell, never use CDP device emulation on the tab.
  win.setBounds({
    x: 0,
    y: 0,
    width: Math.max(320, Math.min(1920, width)),
    height: Math.max(240, Math.min(1200, height)),
  });
}

function attachDisplayWheel(win, dir) {
  if (!dir || process.platform !== 'linux') return;
  const stat = fs.lstatSync(dir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid() ||
    stat.mode & 0o077 ||
    process.env.XAUTHORITY !== path.join(dir, 'auth')
  )
    throw Error('Expected a private Mia display directory');
  const clients = new Set();
  const server = net.createServer((socket) => {
    clients.add(socket);
    socket.once('close', () => clients.delete(socket));
    let line = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      line += chunk;
      let end;
      while ((end = line.indexOf('\n')) >= 0) {
        const message = line.slice(0, end);
        line = line.slice(end + 1);
        if (message.length > 512) continue;
        try {
          const event = JSON.parse(message);
          if (event.type === 'resize') resizeBrowser(win, event);
          else dispatchWheel(win, event);
        } catch {
          /* Window or view closed. */
        }
      }
      if (line.length > 512) socket.destroy();
    });
    socket.on('error', () => socket.destroy());
  });
  const address = path.join(dir, 'wheel.sock');
  server.on('error', () => server.close());
  server.listen(address);
  win.once('closed', () => {
    server.close();
    for (const client of clients) client.destroy();
  });
}
module.exports = { dispatchWheel, attachDisplayWheel, resizeBrowser };
