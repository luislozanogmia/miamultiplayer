const assert = require('node:assert/strict');
const first = (a, id) => a.find(([v]) => v === id)?.[1];
const diff = (a, b) => (Number.isFinite(a - b) ? a - b : null);
const stats = (a) => {
  const v = a.filter(Number.isFinite).sort((x, y) => x - y);
  return v.length ? [0.5, 0.95].map((q) => v[Math.ceil(q * v.length) - 1].toFixed(1)).join(' / ') : '—';
};
function compare(trace) {
  return ['typing', 'page', 'list', 'animation'].map((name) => {
    const h = trace.hybrid[name],
      n = trace.native[name],
      anim = !n;
    const ids = anim ? h.pixels[0].map((t) => t[0]).filter((i) => i > 0) : h.dispatch.map((_, i) => i + 1);
    assert(ids.length > 40);
    const rows = ids.map((i) => {
      const source = first(h.pixels[0], i),
        display = first(h.pixels[1], i),
        callback = first(h.changes, i);
      const start = anim ? source : h.dispatch[i - 1];
      return {
        id: i,
        native: anim ? null : diff(first(n.pixels[0], i), n.dispatch[i - 1]),
        vm: diff(source, start),
        callback: diff(callback, start),
        display: diff(display, start),
        gap: diff(display, callback),
        behind: diff(display, source),
      };
    });
    const summary = { name, seen: rows.filter((r) => r.display !== null).length, total: ids.length };
    for (const k of ['native', 'vm', 'callback', 'display', 'gap', 'behind'])
      summary[k] = stats(rows.map((r) => r[k]));
    return { summary, rows };
  });
}
if (require.main === module) console.table(compare(require('./trace.json')).map((g) => g.summary));
module.exports = compare;
