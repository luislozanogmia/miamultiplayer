'use strict';

// Both buffers contain exactly the active Chromium surface, in native BGRA order.
// A scroll hint only selects a candidate. Every reused row is byte-verified.
function damage(before, after, width, height, scroll = 0) {
  const stride = width * 4;
  if (!before || before.length !== after.length || after.length !== stride * height) return null;
  const same = (y, src) =>
    after.subarray(y * stride, (y + 1) * stride).equals(before.subarray(src * stride, (src + 1) * stride));
  let top = 0,
    bottom = height;
  while (top < bottom && same(top, top)) top++;
  if (top === bottom) return { unchanged: true };
  while (bottom > top && same(bottom - 1, bottom - 1)) bottom--;
  const dy = Math.round(scroll);
  let copy;
  if (dy && Math.abs(dy) < (bottom - top) / 2) {
    const first = top + Math.max(0, -dy),
      last = bottom - Math.max(0, dy);
    const a = after.subarray(first * stride, last * stride);
    if (a.equals(before.subarray((first + dy) * stride, (last + dy) * stride))) {
      copy = { from: first + dy, to: first, height: last - first };
      if (dy > 0) top = last;
      else bottom = first;
    }
  }
  let left = width,
    right = 0;
  for (let y = top; y < bottom; y++) {
    if (!left && right === width) break;
    let x = 0,
      end = width;
    const row = y * stride;
    while (x < left && before.readUInt32LE(row + x * 4) === after.readUInt32LE(row + x * 4)) x++;
    if (x < left) left = x;
    while (
      end > right &&
      before.readUInt32LE(row + (end - 1) * 4) === after.readUInt32LE(row + (end - 1) * 4)
    )
      end--;
    if (end > right) right = end;
  }
  if (right <= left || (!copy && (right - left) * (bottom - top) >= width * height * 0.85)) return null;
  return { rect: { x: left, y: top, width: right - left, height: bottom - top }, copy };
}

function createEncoder(nativeImage) {
  let last;
  return {
    reset() {
      last = null;
    },
    encode(frame, after, scroll) {
      const { data, ...meta } = frame;
      if (last?.seq === frame.seq) return after === last.base ? last.packet : frame;
      const image = nativeImage.createFromBuffer(Buffer.from(data, 'base64'));
      if (image.isEmpty()) throw Error('Invalid Chromium frame');
      const { width, height } = image.getSize();
      const pixels = image.toBitmap();
      const previous = last;
      const next = (last = {
        seq: frame.seq,
        width,
        height,
        pixels,
        scrollY: frame.scrollY,
        documentId: frame.documentId,
        tab: frame.tabId,
      });
      if (
        !previous ||
        previous.tab !== frame.tabId ||
        previous.documentId !== frame.documentId ||
        previous.seq !== after ||
        previous.width !== width ||
        previous.height !== height
      )
        return frame;
      const dy = frame.scrollY - previous.scrollY || scroll;
      const change = damage(previous.pixels, pixels, width, height, (dy * height) / frame.height);
      if (!change) return frame;
      next.base = after;
      if (change.unchanged) return (next.packet = { ...meta, base: after, unchanged: true });
      const cropped = image.crop(change.rect).toPNG().toString('base64');
      return (next.packet = { ...meta, base: after, ...change, data: cropped });
    },
  };
}
module.exports = { damage, createEncoder };
