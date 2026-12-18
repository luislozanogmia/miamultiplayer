import RFB from '@novnc/novnc';
import { installKeyboard } from './keyboard.js';

let current;
function start() {
  if (document.hidden || current) return;
  document.body.replaceChildren();
  const base = 'ws://' + location.host;
  const r = new RFB(document.body, base + '/rfb', { shared: true });
  const input = new WebSocket(base + '/wheel');

  r.scaleViewport = true;
  r.compressionLevel = 1;
  const canvas = document.querySelector('canvas');
  const cleanup = installKeyboard(r, canvas);
  current = { r, input, cleanup };
  input.onclose = () => {
    if (current?.r === r) r.disconnect();
  };
  let precise = false;
  input.onmessage = ({ data }) => {
    precise = data === 'ready';
  };
  // Keep modifier gestures on the ordinary RFB keyboard/pointer channel.
  canvas.addEventListener(
    'wheel',
    (event) => {
      if (
        !precise ||
        input.readyState !== 1 ||
        event.deltaMode !== 0 ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.altKey ||
        r.viewOnly
      )
        return;
      const box = canvas.getBoundingClientRect();
      const x = Math.floor(((event.clientX - box.left) * canvas.width) / box.width);
      const y = Math.floor(((event.clientY - box.top) * canvas.height) / box.height);
      event.preventDefault();
      event.stopImmediatePropagation();
      input.send(JSON.stringify({ x, y, dx: event.deltaX, dy: event.deltaY }));
    },
    { capture: true, passive: false },
  );
  r.addEventListener('disconnect', () => {
    cleanup();
    input.close();
    if (current?.r !== r) return;
    current = null;
    document.body.textContent = 'Reconnecting to Mia…';
    setTimeout(start, 700);
  });
}
function stop() {
  const last = current;
  current = null;
  last?.cleanup();
  last?.input.close();
  last?.r.disconnect();
}
document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
window.addEventListener('pagehide', stop);
window.addEventListener('pageshow', start);
start();
