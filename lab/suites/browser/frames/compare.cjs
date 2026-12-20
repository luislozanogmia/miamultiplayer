'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const cases = { typing: 55, list: 1000 / 30, page: 1000 / 30, burst: 1000 / 60, animation: 0 };
function percentile(values, q) {
  const ordered = values.filter(Number.isFinite).sort((a, b) => a - b);
  return ordered.length ? Math.round(ordered[Math.ceil(ordered.length * q) - 1] * 10) / 10 : null;
}
function indexFrames(trace, total) {
  const seen = new Map();
  let last = 0,
    backwards = 0,
    previous;
  for (const [id, time, match] of trace) {
    if (!Number.isInteger(id) || id <= 0 || id > total) {
      if (last > 0 || id !== 0) backwards++;
      continue;
    }
    if (id < last) backwards++;
    if (!seen.has(id)) seen.set(id, { time, match, gap: diff(time, previous) });
    last = id;
    previous = time;
  }
  return { seen, backwards, last: trace.at(-1)?.[0] };
}
const diff = (a, b) => (Number.isFinite(a - b) ? Math.round((a - b) * 10) / 10 : null);
function compare(trace) {
  return Object.keys(cases).map((name) => {
    const n = trace.native[name],
      v = trace.viewer[name],
      animation = name === 'animation';
    const total = animation ? 180 : 60;
    if (!animation) assert(n.dispatch.length === total && v.dispatch.length === total);
    const native = indexFrames(n.pixels[0], total),
      source = indexFrames(v.pixels[0], total),
      viewer = indexFrames(v.pixels[1], total);
    const rows = Array.from({ length: total }, (_, i) => {
      const id = i + 1,
        a = native.seen.get(id),
        b = source.seen.get(id),
        c = viewer.seen.get(id);
      return {
        id,
        native: diff(a?.time, n.dispatch[i]),
        source: diff(b?.time, v.dispatch[i]),
        visible: diff(c?.time, v.dispatch[i]),
        nativeSeen: !!a,
        sourceSeen: !!b,
        visibleSeen: !!c,
        lag: diff(c?.time, b?.time),
        gap: c?.gap ?? null,
        sourceGap: b?.gap ?? null,
        nativeGap: a?.gap ?? null,
        matched: !!(b && c),
        equal: b && c ? c.match : null,
      };
    });
    const gaps = rows.map((row) => row.gap);
    const p95 = (k) =>
      percentile(
        rows.map((r) => r[k]),
        0.95,
      );
    const matched = rows.filter((r) => r.matched).length;
    const exact = rows.filter((r) => r.equal === true).length;
    const backwards = native.backwards + source.backwards + viewer.backwards;
    // Separate the number of states Chromium painted from delivery of those pixels.
    // Chromium can combine wheel events, especially during the 60 Hz burst.
    const delivery = source.seen.size ? (100 * exact) / source.seen.size : 0;
    const complete = [native, source, viewer].every((t) => t.last === total);
    const interval = animation ? null : diff(v.dispatch.at(-1), v.dispatch[0]) / (total - 1);
    const validCadence = animation || Math.abs(interval - cases[name]) <= cases[name] * 0.1;
    const pass =
      complete &&
      validCadence &&
      !backwards &&
      delivery >= 99 &&
      source.seen.size >= 0.99 * native.seen.size &&
      (name === 'burst' || source.seen.size >= 0.99 * total);
    return {
      summary: {
        name,
        total,
        native: native.seen.size,
        source: source.seen.size,
        visible: viewer.seen.size,
        matched,
        exact,
        delivery: Math.round(delivery * 100) / 100,
        backwards,
        nativeP95: p95('native'),
        sourceP95: p95('source'),
        visibleP95: p95('visible'),
        lagP95: p95('lag'),
        gapP95: p95('gap'),
        maxGap: percentile(gaps, 1),
        pass,
      },
      rows,
    };
  });
}
module.exports = { compare, cases };
if (require.main === module) {
  const result = compare(JSON.parse(fs.readFileSync(process.argv[2] || __dirname + '/trace.json')));
  console.table(result.map((x) => x.summary));
  if (!result.every((test) => test.summary.pass)) process.exitCode = 1;
}
