// RFB supports wheel ticks, not fractional distances. Advance the first tick
// of a gesture, then charge it against later motion on the same axis.
export function installWheel(r, canvas) {
  let axis = '',
    direction = 0,
    last = -Infinity,
    credit = 0;
  function reset() {
    axis = '';
    direction = credit = 0;
    last = -Infinity;
  }
  canvas.addEventListener('pointerdown', reset);
  window.addEventListener('blur', reset);
  function wheel(e) {
    if (e.deltaMode !== 0 || e.ctrlKey || e.metaKey || e.shiftKey) {
      reset();
      return;
    }
    if (r.forwardWheel?.(e, canvas)) {
      e.preventDefault();
      e.stopImmediatePropagation();
      reset();
      return;
    }
    const next = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? 'y' : 'x';
    const amount = next === 'y' ? e.deltaY : e.deltaX;
    if (!amount || r.viewOnly || r._rfbConnectionState !== 'connected') return;
    const now = performance.now(),
      sign = Math.sign(amount);
    if (next !== axis || direction !== sign || now - last > 650) credit = 0;
    axis = next;
    direction = sign;
    last = now;
    e.preventDefault();
    e.stopImmediatePropagation();
    credit -= Math.min(50, Math.abs(amount));
    if (credit >= 0) return;
    credit += 50;
    r._accumulatedWheelDeltaX = r._accumulatedWheelDeltaY = 0;
    r._handleWheel({
      clientX: e.clientX,
      clientY: e.clientY,
      buttons: e.buttons,
      deltaMode: 0,
      deltaX: axis === 'x' ? 50 * sign : 0,
      deltaY: axis === 'y' ? 50 * sign : 0,
      preventDefault() {},
      stopPropagation() {},
    });
  }
  const capture = { capture: true, passive: false };
  canvas.addEventListener('wheel', wheel, capture);
  const overlay = document.getElementById('stage');
  const fallback = r._eventHandlers?.handleWheel;
  if (!overlay || !fallback) return;
  // A cancelable wheel handler anywhere under the iframe makes Chromium
  // wait for the main thread before it can present a scroll.
  let active = true;
  function route() {
    const needed = overlay.hidden || !overlay.matches(':hover');
    if (active === needed) return;
    active = needed;
    reset();
    if (needed) {
      canvas.addEventListener('wheel', wheel, capture);
      canvas.addEventListener('wheel', fallback);
    } else {
      canvas.removeEventListener('wheel', wheel, true);
      canvas.removeEventListener('wheel', fallback);
    }
  }
  const observer = new MutationObserver(route);
  observer.observe(overlay, { attributes: true, attributeFilter: ['hidden'] });
  for (const event of ['pointerenter', 'pointerleave']) overlay.addEventListener(event, route);
  canvas.addEventListener('pointerenter', route);
  r.addEventListener(
    'disconnect',
    () => {
      observer.disconnect();
      for (const event of ['pointerenter', 'pointerleave']) overlay.removeEventListener(event, route);
      canvas.removeEventListener('pointerenter', route);
      canvas.removeEventListener('wheel', wheel, true);
    },
    { once: true },
  );
  route();
}
