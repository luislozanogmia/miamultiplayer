'use strict';
// Evaluate sanitized Hub observations offline. This command cannot contact a VM.
const { readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const file = (name) => join(process.env.HOME, name);
const { runs, preparationMs } = JSON.parse(readFileSync(file('rollout.json'), 'utf8'));
const duration = (n) => Number.isSafeInteger(n) && n >= 0;
assert.ok(duration(preparationMs) && preparationMs > 0);
assert.equal(runs.length, 6);
const budget = 180000;
const summaries = runs.map(({ report, rows }, index) => {
  const back = index % 2 === 1;
  const trial = Math.floor(index / 2) + 1;
  const key = (back ? 'back' : 'forward') + (trial === 1 ? '' : trial);
  assert.equal(report.direction, key);
  assert.equal(report.samples, rows.length);
  assert.ok(rows.length >= 6);
  const { baselineMs, startedMs, installerMs, hubMs, finalMs, baseline, healthy, missing } = report;
  const times = [baselineMs, startedMs, installerMs, hubMs, finalMs];
  assert.ok(times.every((t, i) => duration(t) && (!i || t >= times[i - 1])));
  let lastBad = -1;
  for (const [i, row] of rows.entries()) {
    assert.equal(row.length, 9);
    assert.ok(
      duration(row[0]) &&
        (i === 0 ? row[0] < 2000 : row[0] > rows[i - 1][0] && row[0] - rows[i - 1][0] <= 3000),
    );
    assert.ok(row.slice(1).every((v) => v === 0 || v === 1));
    if (row.includes(0, 1)) lastBad = i;
  }
  const ready = rows[lastBad + 1]?.[0];
  const stable = rows.at(-1)[0] - ready;
  const passed =
    baseline === 5 &&
    healthy === baseline &&
    missing === 0 &&
    report.expectedVersion === true &&
    !rows[0].includes(0, 1) &&
    stable >= 10000 &&
    Math.abs(finalMs - baselineMs - rows.at(-1)[0]) <= 3500 &&
    finalMs <= budget;
  return { trial, back, installerMs, hubMs, finalMs, stable, passed };
});
const passed = summaries.every((s) => s.passed);
const secs = (ms) => (ms / 1000).toFixed(1) + ' s';
const median = (back) =>
  summaries
    .filter((s) => s.back === back)
    .map((s) => s.finalMs)
    .sort((a, b) => a - b)[1];
const chart = summaries
  .map((s) => {
    const bar = (from, to) =>
      '<i style="width:' + (100 * (to - from)) / Math.max(budget, s.finalMs) + '%"></i>';
    return (
      '<div><b>' +
      (s.back ? 'Rollback' : 'Upgrade') +
      ' ' +
      s.trial +
      '</b><section>' +
      bar(0, s.installerMs) +
      bar(s.installerMs, s.hubMs) +
      bar(s.hubMs, s.finalMs) +
      '</section><strong>' +
      secs(s.finalMs) +
      '</strong></div>' +
      '<small>Installer ' +
      secs(s.installerMs) +
      ' · Hub checked by ' +
      secs(s.hubMs) +
      ' · ' +
      (s.passed ? 'Passed' : 'Failed') +
      '</small>'
    );
  })
  .join('');
writeFileSync(
  file('rollout.html'),
  `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Mia Lab · Team rollout</title><style>
body{max-width:940px;margin:5vw auto;padding:0 5vw;font:15px system-ui;color:#151515}
h1{font-size:clamp(28px,5vw,52px);letter-spacing:-.04em}p{max-width:76ch;line-height:1.5}
div{display:grid;grid-template-columns:6em 1fr 4.5em;gap:.7em;align-items:center;border-top:1px solid;margin:24px 0 6px;padding-top:14px}
section{display:flex;background:#eee;height:26px}i{background:#111}i+i{background:#666}i+i+i{background:#aaa}
strong{text-align:right}small{color:#555}</style>
MIA LAB / TEAM ROLLOUT <h1>${passed ? 'Passed' : 'Failed'} · 180 second budget</h1>
<p>Median upgrade <b>${secs(median(false))}</b> · Median rollback <b>${secs(median(true))}</b></p>
<p>Each bar starts with the baseline check and SDK transfer. Black ends when the installer returns.
Dark gray covers Hub polling. Light gray covers the stability check.</p>
${chart}<h2>Preparation · ${secs(preparationMs)}</h2>
<p>Preparation runs separately while the old version serves requests. The timed switch includes five Hub checks and requires eight HTTP probes to stay healthy for at least ten seconds. Queue time before the installer is invoked is excluded.</p>`,
);
console.log(JSON.stringify({ passed, upgradeMedianMs: median(false), rollbackMedianMs: median(true) }));
if (!passed) process.exitCode = 1;
