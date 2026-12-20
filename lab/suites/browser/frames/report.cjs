'use strict';
const { compare } = require('./compare.cjs');
const fs = require('node:fs');
const files = process.argv.slice(2);
if (!files.length) files.push(__dirname + '/trace.json');
const runs = files.map(file => compare(JSON.parse(fs.readFileSync(file, 'utf8'))));
const data = runs[0];
const labels = {
  typing: 'Typing',
  list: 'Nested list',
  page: 'Page scroll',
  burst: 'Fast scroll',
  animation: 'Animation',
};
const fmt = (x) => (x == null ? '—' : x + ' ms');
function section({ summary: s, rows }) {
  const series = s.name === 'animation' ? ['lag', 'gap'] : ['native', 'source', 'visible'];
  const top = Math.max(50, ...rows.flatMap((r) => series.map((k) => r[k] || 0)));
  const width = 1080 / rows.length;
  const colors = ['#aaa', '#666', '#111'];
  const plot = rows
    .map((r, i) => {
      const x = i * width;
      const title = 'Frame ' + r.id + ' · ' + series.map((k) => k + ' ' + fmt(r[k])).join(' · ');
      const bars = series
        .map((k, j) => {
          if (r[k] == null) return '';
          const h = Math.max(1, (r[k] * 138) / top);
          return (
            '<rect x="' +
            (x + (j * width) / series.length) +
            '" y="' +
            (140 - h) +
            '" width="' +
            (width / series.length - 0.3) +
            '" height="' +
            h +
            '" fill="' +
            colors[j] +
            '"/>'
          );
        })
        .join('');
      const status = r.equal ? '#eee' : r.matched ? '#888' : 'black';
      return (
        '<g><title>' +
        title +
        '</title><rect x="' +
        x +
        '" width="' +
        width +
        '" height="154" fill="transparent"/>' +
        bars +
        '<rect x="' +
        x +
        '" y="145" width="' +
        (width - 0.4) +
        '" height="9" fill="' +
        status +
        '"/></g>'
      );
    })
    .join('');
  const legend = series.map((k, j) => '<span style="color:' + colors[j] + '">■</span> ' + k).join(' &nbsp; ');
  return `<section><h2>${labels[s.name]} · ${s.pass ? 'Pass' : 'Review'}</h2>
  <div class="metrics"><div>Native / source / viewer<b>${s.native} / ${s.source} / ${s.visible}</b></div>
  <div>Exact source regions<b>${s.exact} of ${s.source}</b></div>
  <div>Added delay p95<b>${fmt(s.lagP95)}</b></div>
  <div>Longest viewer gap<b>${fmt(s.maxGap)}</b></div></div>
  <div>${legend} &nbsp; · &nbsp; scale 0–${Math.ceil(top)} ms &nbsp; · &nbsp; ${s.total} expected states</div>
  <svg viewBox="0 0 1080 156" role="img" aria-label="${labels[s.name]} timings in milliseconds">${plot}</svg>
  <details><summary>Inspect individual frames</summary><table><thead><tr><th>Frame</th><th>Native</th><th>Source</th><th>Viewer</th><th>Added delay</th><th>Native gap</th><th>Source gap</th><th>Viewer gap</th><th>Region</th></tr></thead>
  <tbody>${rows.map((r) => `<tr><td>${r.id}</td>${['native', 'source', 'visible', 'lag', 'nativeGap', 'sourceGap', 'gap'].map((k) => '<td>' + fmt(r[k]) + '</td>').join('')}<td>${!r.sourceSeen ? 'no source' : !r.visibleSeen ? 'missed' : r.equal ? 'exact' : 'different'}</td></tr>`).join('')}</tbody></table></details></section>`;
}
function overview() {
  const rows = data.map(({summary: {name}}, i) => {
    const trials = runs.map(run => run[i].summary);
    const total = key => trials.reduce((n, trial) => n + trial[key], 0);
    const exact = total('exact'), source = total('source');
    const coverage = source ? 100 * exact / source : 0;
    const pass = trials.filter(s => s.pass).length;
    return '<tr><th>' + labels[name] + '</th><td>' + total('total') + '</td><td>' + source +
      '</td><td>' + exact + '</td><td>' + coverage.toFixed(2) + '%</td><td>' + pass + ' / ' + runs.length + '</td></tr>';
  });
  return '<table><thead><tr><th>Workload</th><th>Expected</th><th>Source</th><th>Exact</th><th>Delivery</th><th>Passing runs</th></tr></thead><tbody>' +
    rows.join('') + '</tbody></table><p>Delivery compares exact regions with the states Mia painted. A run must also meet the cadence, source coverage, final state and ordering checks.</p>' +
    runs.map((run, i) => '<details' + (i === 0 ? ' open' : '') + '><summary>Run ' + (i+1) +
      ' · ' + run.filter(t => t.summary.pass).length + ' of ' + run.length + ' workloads passed</summary>' +
      run.map(section).join('') + '</details>').join('');
}
fs.writeFileSync(
  __dirname + '/report.html',
  `<!doctype html><meta charset="utf-8"><meta name=viewport content="width=device-width,initial-scale=1"><title>Mia • Frame lab</title>
<style>body{margin:5vw auto;max-width:1100px;padding:0 4vw;font:14px/1.5 system-ui;color:#111;background:white}section{border-top:1px solid;padding:15px 0 32px}h1,h2,b{letter-spacing:-.04em}h1{font-size:42px;margin:0}h2{font-size:25px;margin:0}b{display:block;font:600 24px system-ui}.metrics{display:grid;grid-template-columns:repeat(auto-fit,minmax(165px,1fr));gap:16px;margin:14px 0 20px}summary{cursor:pointer}details{overflow:auto}table{width:100%;text-align:right;font-variant-numeric:tabular-nums}td,th{padding:5px;border-bottom:1px solid #ddd}svg{width:100%;margin:8px 0}svg g:hover{opacity:.55}p{max-width:85ch}</style>
<h1>Mia / Frame lab</h1><p>Native Chrome, Mia’s virtual display and the viewer’s Chrome window on the same machine. Bars show time from input to pixels. Animation shows added delay and time between frames. The strip below marks unpaired states in black and differing regions in gray.</p>
${runs.length > 1 ? overview() : data.map(section).join('')}<p>Each sample compares a region of the synthetic fixture. Input coalescing can skip states before capture. Timing excludes WAN latency and physical display scanout.</p>`,
);
