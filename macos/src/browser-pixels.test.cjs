'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { damage } = require('./browser-pixels.cjs');

test('damage reconstructs every byte for changes, scrolling, and fixed content', () => {
  const w = 31,
    h = 51,
    stride = 4 * w;
  const before = Buffer.alloc(stride * h);
  for (let i = 0; i < w * h; i++) before.writeUInt32LE(i, i * 4);
  assert.deepEqual(damage(before, before, w, h), { unchanged: true });
  for (const dy of [-12, 0, 11]) {
    for (const fixed of [false, true]) {
      const after = Buffer.from(before);
      if (dy) before.copy(after, Math.max(-dy, 0) * stride, Math.max(0, dy) * stride);
      if (fixed || !dy) after[25 * stride + 17] ^= 1;
      const packet = damage(before, after, w, h, dy);
      if (!dy) assert.deepEqual(packet.rect, { x: 4, y: 25, width: 1, height: 1 });
      if (dy && !fixed) assert.ok(packet?.copy);
      if (fixed) assert.ok(!packet?.copy);
      if (!packet) continue;
      const output = Buffer.from(before);
      const { copy, rect } = packet;
      if (copy) before.copy(output, copy.to * stride, copy.from * stride, (copy.from + copy.height) * stride);
      for (let y = rect.y; y < rect.y + rect.height; y++) {
        const start = y * stride + rect.x * 4;
        after.copy(output, start, start, start + rect.width * 4);
      }
      assert.deepEqual(output, after);
    }
  }
});
