import { installWheel } from './hybrid/wheel.js';
import { installKeyboard } from './keyboard.js';
import RFB from '@novnc/novnc';
export function connect(el) {
  const r = new RFB(el, 'ws://' + location.host + '/pixels', { shared: true });
  r.scaleViewport = true;
  r.qualityLevel = 9;
  r.compressionLevel = 1;
  installKeyboard(r, el.querySelector('canvas'));
  installWheel(r, el.querySelector('canvas'));
  return r;
}
