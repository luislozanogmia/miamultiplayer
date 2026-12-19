#!/usr/bin/env node
'use strict';
const path = require('node:path');
const { Lab } = require('./runner/runner.cjs');
const { check } = require('./registry/check.cjs');
const root = path.resolve(__dirname, '..');
async function main([action = 'serve', ...args]) {
  if (action === 'serve') return require('./server/server.cjs').main();
  if (action === 'list') return console.log(JSON.stringify(new Lab({ root }).state(), null, 2));
  const strict = args.includes('--strict');
  args = args.filter((a) => a !== '--strict');
  if (action === 'check' || action === 'all') {
    console.log(check(root) + ' test files registered exactly once.');
    if (action === 'check') return;
  }
  const lab = new Lab({ root });
  const suites = lab.suites();
  const matches = (s) =>
    action === 'all' ||
    s.area === action ||
    s.tier === action ||
    (action === 'backend' && s.files.some((f) => f.startsWith('backend/'))) ||
    (action === 'run' && args.includes(s.id));
  const selected = suites.filter(matches);
  if (action === 'run' && selected.length !== new Set(args).size)
    throw Error('Unknown suite ID. See npm run lab:list.');
  if (!selected.length) throw Error('No suites for ' + action);
  for (const s of selected.filter((s) => !s.runnable)) console.log('BLOCKED', s.id, s.reason);
  const available = selected.filter((s) => s.runnable);
  if (!available.length || (action === 'run' && available.length !== selected.length))
    throw Error('Requested suites unavailable.');
  console.log('Running ' + available.length + ' suites');
  const runs = lab.enqueue(available.map((s) => s.id));
  await lab.pending;
  const records = new Map(lab.runs().map((r) => [r.id, r]));
  let passed = 0,
    failed = 0,
    skipped = 0;
  for (const run of runs) {
    const r = records.get(run.id);
    if (!r) throw Error('Missing result for ' + run.suiteId);
    console.log(
      r.status.toUpperCase(),
      r.suiteId,
      r.passed + ' passed, ' + r.failed + ' failed, ' + r.skipped + ' skipped',
    );
    if (r.status !== 'passed') {
      console.error(r.output || r.summary);
      process.exitCode = 1;
    }
    passed += r.passed;
    failed += r.failed;
    skipped += r.skipped;
  }
  console.log({ passed, failed, skipped, blocked: selected.length - available.length });
  if (strict && available.length !== selected.length) process.exitCode = 1;
}
main(process.argv.slice(2)).catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
