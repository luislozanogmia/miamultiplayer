import RFB from '@novnc/novnc';
import { installKeyboard } from './keyboard.js';

// The lab loads this same entry point inside Mia. No HTML replicas of tabs,
// page content or the address bar. The local controls belong to the chat.
if (!window.miaDesktop?.browser) mount();
function mount() {
  const panel = document.getElementById('localBrowserWindow');
  if (!panel) return;
  const surface = document.createElement('div');
  surface.className = 'remote-surface';
  surface.setAttribute('aria-label', 'Mia browser');
  panel.classList.add('remote-display');
  const left = document.getElementById('localBrowserSidebarBtn');
  const right = document.getElementById('localBrowserMiaToggle');
  panel.append(surface, left, right, document.getElementById('localBrowserCloseBtn'));

  let current,
    open = false,
    retry,
    refresh;
  let state = {};
  const api = async (path, data) => {
    const response = await fetch(
      '/api/browser-view/' + path,
      data
        ? {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(data),
          }
        : {},
    );
    if (!response.ok) throw Error('Browser command failed');
    return response.json();
  };
  function update() {
    if (open && !document.hidden)
      api('state')
        .then((next) => {
          state = next;
        })
        .catch(() => {});
  }
  async function command(action, value) {
    await api('command', { action, value });
    update();
  }
  function socket(name) {
    const url = new URL('/api/browser-view/' + name, location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return url.href;
  }
  function start() {
    if (!open || document.hidden || current) return;
    surface.replaceChildren();
    clearTimeout(retry);
    update();
    refresh = setInterval(update, 3000);
    const r = new RFB(surface, socket('socket'), { shared: true });
    const input = new WebSocket(socket('wheel'));

    // The virtual screen is a ceiling. Only display the actual Electron
    // window, anchored at (0, 0), with one CSS pixel per browser pixel.
    r.clipViewport = true;
    r.compressionLevel = 1;
    const canvas = surface.querySelector('canvas');
    const cleanup = installKeyboard(r, canvas);
    let timer, lastWidth, lastHeight;
    function resize(event) {
      clearTimeout(timer);
      const width = surface.clientWidth, height = surface.clientHeight;
      if (input.readyState !== 1 || !width || !height) return;
      // A returning viewer can reclaim its size after another client resized the VM.
      if (!event && width === lastWidth && height === lastHeight) return;
      lastWidth = width;
      lastHeight = height;
      input.send(JSON.stringify({ type: 'resize', width, height }));
    }
    function paneClick(event) {
      if (left.contains(event.target) || right.contains(event.target)) resize();
    }
    // Send the new bounds in the click task, before the first resized paint.
    // Coalesce repeated window/drag changes without delaying a discrete toggle.
    panel.addEventListener('click', paneClick);
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      if (surface.clientWidth !== lastWidth || surface.clientHeight !== lastHeight)
        timer = setTimeout(resize, 65);
    });
    observer.observe(surface);
    window.addEventListener('focus', resize);
    surface.addEventListener('pointerenter', resize);
    function dispose() {
      observer.disconnect();
      panel.removeEventListener('click', paneClick);
      window.removeEventListener('focus', resize);
      surface.removeEventListener('pointerenter', resize);
      clearTimeout(timer);
      cleanup();
    }
    current = { r, input, cleanup: dispose };
    input.onclose = () => {
      if (current?.r === r) r.disconnect();
    };
    let precise = false;
    input.onmessage = ({ data }) => {
      precise = data === 'ready';
      if (precise) resize(true);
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
      dispose();
      input.close();
      if (current?.r !== r) return;
      current = null;
      clearInterval(refresh);
      surface.textContent = 'Reconnecting to Mia…';
      retry = setTimeout(start, 1000);
    });
  }
  function stop() {
    clearInterval(refresh);
    clearTimeout(retry);
    const last = current;
    current = null;
    last?.cleanup();
    last?.input.close();
    last?.r.disconnect();
    surface.replaceChildren();
  }
  document.addEventListener('visibilitychange', () => (document.hidden ? stop() : start()));
  window.addEventListener('pagehide', stop);
  window.addEventListener('pageshow', start);
  window.miaNativeBrowser = {
    render(visible) {
      open = !!visible;
      if (open) start();
      else {
        stop();
      }
    },
    refresh: update,
    navigate(value) {
      command('navigate', value).catch(update);
      return true;
    },
    openTab(value) {
      command('new')
        .then(() => command('navigate', value))
        .catch(update);
    },
    action(name) {
      command(name).catch(update);
    },
    counts() {
      return { tabs: state.tabs?.length || 0, groups: state.groups?.length || 0 };
    },
    currentPage() {
      return state.tabs?.find((tab) => tab.id === state.activeId) || null;
    },
  };
}
