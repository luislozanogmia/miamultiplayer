const { test } = require('node:test');
const assert = require('node:assert/strict');
const { compare, cases } = require('./frames/compare.cjs');
function scenario() {
  const trace = { native: {}, viewer: {} };
  for (const [name, period] of Object.entries(cases)) {
    const dispatch = period ? Array.from({ length: 60 }, (_, i) => i * period) : [];
    const source = Array.from({ length: period ? 60 : 180 }, (_, i) => [
      i + 1,
      i * (period || 16) + 10,
      true,
    ]);
    trace.native[name] = { dispatch, pixels: [source.slice()] };
    trace.viewer[name] = { dispatch, pixels: [source, source.map(([id, t]) => [id, t + 12, true])] };
  }
  return trace;
}
test('matches frame ids and isolates display delay', () => {
  const result = compare(scenario());
  assert(result.every((x) => x.summary.pass && x.summary.lagP95 === 12));
  assert.equal(result.at(-1).summary.visibleP95, null);
});
test('missing, reversed, changed and coalesced states remain distinct', () => {
  const t = scenario();
  t.viewer.typing.pixels[1].splice(4, 1);
  t.viewer.list.pixels[1][3][2] = false;
  t.viewer.page.pixels[1].splice(4, 0, [2, 120, true]);
  for (const pixels of t.viewer.burst.pixels) pixels.splice(2, 1);
  t.native.burst.pixels[0].splice(2, 1);
  t.viewer.animation.pixels[1].pop();
  const [typing, list, page, burst, animation] = compare(t);
  assert.equal(typing.rows[4].lag, null);
  assert.equal(typing.rows[5].gap, 110);
  assert.equal(list.summary.exact, 59);
  assert.equal(page.summary.backwards, 1);
  assert.equal(burst.summary.delivery, 100);
  assert.equal(burst.summary.source, 59);
  assert(burst.summary.pass);
  assert([typing, list, page, animation].every((t) => !t.summary.pass));
});
test('cannot certify a slow replay or empty source', () => {
  const t = scenario();
  t.viewer.burst.dispatch = t.viewer.burst.dispatch.map((x) => 2 * x);
  t.viewer.typing.pixels[0] = [];
  assert(!compare(t).find((x) => x.summary.name === 'burst').summary.pass);
  assert(!compare(t)[0].summary.pass);
});

test('terminal reset, invalid frame, overshoot or transient reset fails the gate', () => {
  for (const id of [0, -1, 61]) {
    const t = scenario();
    t.viewer.page.pixels[1].push([id, 3000, false]);
    assert(!compare(t)[2].summary.pass);
  }
  const t = scenario();
  t.viewer.page.pixels[1].splice(20, 0, [0, 668, false]);
  assert(!compare(t)[2].summary.pass);
});
