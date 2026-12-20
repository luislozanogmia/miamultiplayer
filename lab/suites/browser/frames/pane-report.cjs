// node frames/pane-report.cjs before1.json after1.json ... > panes.html
const fs = require('node:fs');
const assert = require('node:assert/strict');
const files = process.argv.slice(2);
assert(files.length >= 6 && files.length % 2 === 0);
const runs = files.map((file) => JSON.parse(fs.readFileSync(file)));
for (const run of runs) {
  assert.equal(run.length, 12);
  assert.deepEqual(
    run.map((r) => [r.side, r.action]),
    runs[0].map((r) => [r.side, r.action]),
  );
}
const groups = [0, 1].map((i) => runs.filter((_, j) => j % 2 === i).flat());
const q = (rows, n) =>
  rows.map((r) => r.ms ?? Infinity).sort((a, b) => a - b)[Math.ceil(rows.length * n) - 1];
console.log(`<!doctype html><meta charset=utf-8><title>Mia | Pane timing</title>
<style>body{font:15px system-ui;margin:5% auto;padding:0 4%;max-width:1000px}h1{font-size:42px;letter-spacing:-2px}section{border-top:1px solid;margin:28px 0}article{display:grid;grid-template-columns:80px 1fr 90px;gap:10px;align-items:center;margin:7px 0}i{height:21px;background:black}small{color:#555}svg{width:100%;height:18px}summary{cursor:pointer}</style>
<h1>Mia / Sidebar timing</h1><p>Click to settled page pixels in local Chrome. Median bars share a 250 ms scale. Each run discards one warm-up cycle. No network delay added.</p>`);
for (const name of ['All', 'left collapse', 'left expand', 'right collapse', 'right expand']) {
  console.log('<section><h2>' + name + '</h2>');
  for (const [i, group] of groups.entries()) {
    const rows = group.filter((r) => name === 'All' || r.side + ' ' + r.action === name);
    const label = i ? 'After' : 'Before';
    const median = q(rows, 0.5);
    console.error(name, label, median, q(rows, 0.95), rows.filter((r) => r.ms == null).length);
    console.log(
      `<article>${label}<i style="width:${Math.min(100, median / 2.5)}%"></i><b>${median} ms</b></article><small>p95 ${q(rows, 0.95)} ms · ${rows.filter((r) => r.ms !== null).length}/${rows.length} settled</small>`,
    );
    if (name === 'All') continue;
    console.log(
      '<details><summary>Frame samples · 0–450 ms · gray until both markers settle, black after</summary>',
    );
    for (const row of rows) {
      console.log(
        '<article>' +
          label +
          '<svg viewBox="0 0 450 18" preserveAspectRatio="none">' +
          row.frames
            .map(
              ([t, w, c, center, edge], j) =>
                `<rect x="${t}" width="${Math.max(1, (row.frames[j + 1]?.[0] ?? 450) - t - 1)}" height="18" fill="${row.ms !== null && t >= row.ms ? 'black' : '#bbb'}"><title>${t} ms · panel ${w}px · canvas ${c}px · center ${center} · edge ${edge}</title></rect>`,
            )
            .join('') +
          '</svg>' +
          (row.ms ?? 'miss') +
          ' ms</article>',
      );
    }
    console.log('</details>');
  }
  console.log('</section>');
}
