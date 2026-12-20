// The guest uses Linux shortcuts. Keep Mac layout modifiers off the guest
// keyboard so an Option character is sent as text, not as an Alt shortcut.
export function installKeyboard(r, canvas) {
  const apple = /Mac|iPhone|iPad/i.test(navigator.platform);
  const ctrl = 0xffe3,
    alt = 0xffe9;
  const held = new Set(),
    consumed = new Set();
  const stop = (e) => {
    e.preventDefault();
    e.stopImmediatePropagation();
  };
  const codes = {
    0xffe3: 'ControlLeft',
    0xffe9: 'AltLeft',
    0xffea: 'AltRight',
    0xfe03: 'AltRight',
    0xffe1: 'ShiftLeft',
  };
  const key = (sym, down) => r.sendKey(sym, codes[sym] || '', down);
  function release() {
    if (held.size) key(ctrl, false);
    held.clear();
    consumed.clear();
  }
  canvas.addEventListener('blur', release);
  window.addEventListener('blur', release);
  function handle(e) {
    const down = e.type === 'keydown',
      code = e.code;
    if (apple && /^Meta(Left|Right)$/.test(code)) {
      stop(e);
      if (down) {
        if (!held.size) key(ctrl, true);
        held.add(code);
      } else if (held.delete(code) && !held.size) key(ctrl, false);
      return;
    }
    if (apple && /^Alt(Left|Right)$/.test(code)) {
      stop(e);
      return;
    }
    if (!down) {
      if (consumed.delete(code)) stop(e);
      return;
    }
    if (e.isComposing) return;
    const command = apple && e.metaKey;
    const option = apple && e.altKey;
    const altgr = e.getModifierState('AltGraph') || (e.ctrlKey && e.altKey && e.key === '@');
    // Some browser layouts emit shifted symbols without a separate Shift event.
    if (
      !e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      e.key.length === 1 &&
      (/^[A-Z]$/.test(e.key) || '~!@#$%^&*()_+{}|:"<>?'.includes(e.key))
    ) {
      stop(e);
      consumed.add(code);
      key(0xffe1, true);
      r.sendKey(e.key.codePointAt(0), code);
      key(0xffe1, false);
      return;
    }
    let sym,
      withCtrl = false,
      withAlt = false,
      dropCtrl = false;
    if (command && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) {
      sym = ['ArrowLeft', 'ArrowUp'].includes(e.key) ? 0xff50 : 0xff57;
      dropCtrl = e.key === 'ArrowLeft' || e.key === 'ArrowRight';
      withCtrl = !dropCtrl;
    } else if (command && /^Key[A-Z]$/.test(code)) {
      sym = code.charCodeAt(3) + 32;
      withCtrl = true;
      withAlt = option;
    } else if (option && ['ArrowLeft', 'ArrowRight', 'Backspace', 'Delete'].includes(e.key)) {
      sym = { ArrowLeft: 0xff51, ArrowRight: 0xff53, Backspace: 0xff08, Delete: 0xffff }[e.key];
      withCtrl = true;
    } else if (!command && (option || altgr || e.key === '@') && Array.from(e.key).length === 1) {
      const cp = e.key.codePointAt(0);
      sym = cp <= 255 ? cp : 0x1000000 + cp;
      dropCtrl = e.ctrlKey;
    } else return;
    stop(e);
    consumed.add(code);
    if (dropCtrl) key(ctrl, false);
    if (altgr && !apple) {
      key(alt, false);
      key(0xfe03, false);
      key(0xffea, false);
    }
    const addCtrl = withCtrl && !held.size && !e.ctrlKey;
    if (addCtrl) key(ctrl, true);
    if (withAlt) key(alt, true);
    const redo = command && e.shiftKey && code === 'KeyZ';
    if (redo) key(0xffe1, false);
    const shift = command && e.shiftKey && !redo;
    if (shift) key(0xffe1, true);
    if (redo) r.sendKey(121, 'KeyY');
    else if (sym === 64) {
      if (!e.shiftKey) key(0xffe1, true);
      r.sendKey(64, 'Digit2');
      if (!e.shiftKey) key(0xffe1, false);
    } else if (command && /^Key[A-Z]$/.test(code)) r.sendKey(sym, code);
    else key(sym);
    if (shift) key(0xffe1, false);
    if (withAlt) key(alt, false);
    if (addCtrl) key(ctrl, false);
    if (dropCtrl && (held.size || e.ctrlKey)) key(ctrl, true);
  }
  for (const type of ['keydown', 'keyup']) canvas.addEventListener(type, handle, { capture: true });
  return () => {
    window.removeEventListener('blur', release);
    canvas.removeEventListener('blur', release);
    for (const type of ['keydown', 'keyup']) canvas.removeEventListener(type, handle, { capture: true });
    release();
  };
}
