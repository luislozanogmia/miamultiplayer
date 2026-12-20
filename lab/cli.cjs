#!/usr/bin/env node
'use strict';
const path = require('node:path');
const { createHome, verifyHome, verifyServer } = require('./runner/disposable.cjs');
const { Lab } = require('./runner/runner.cjs');
const { check } = require('./registry/check.cjs');
const root = path.resolve(__dirname, '..');
async function main([action = 'serve', ...args]) {
  if (action === 'create-home') return console.log(createHome());
  if (action === 'serve') return require('./server/server.cjs').main();
  if (action === 'list') return console.log(JSON.stringify(new Lab({ root }).state(), null, 2));
  const strict = args.includes('--strict');
  const output = args.includes('--output');
  args = args.filter((a) => a !== '--strict' && a !== '--output');
  if (output && (action !== 'run' || args.length !== 1)) throw Error('--output requires one suite ID');
  if (action === 'check' || action === 'all') {
    console.log(check(root) + ' test files registered exactly once.');
    if (action === 'check') return;
  }
  const lab = new Lab({ root });
  const suites = lab.suites();
  if (action === 'manual') {
    const suite = suites.find((s) => s.manual && s.id === args[0]);
    const home = process.env.MIA_LAB_INSTALL_HOME;
    if (
      args.length !== 1 ||
      !suite ||
      !suite.files.length ||
      !home ||
      !path.isAbsolute(home) ||
      process.env.MIA_LAB_ISOLATED !== '1'
    )
      throw Error('Select a manual suite and set MIA_LAB_ISOLATED=1 and MIA_LAB_INSTALL_HOME.');
    if (suite.id === 'installed-checks' || suite.id === 'installed-cycle') verifyHome(home);
    const env = { PATH: process.env.PATH, HOME: home };
    if (suite.id === 'personal-install') {
      const image = process.env.MIA_LAB_IMAGE || '';
      const sdk = process.env.MIA_LAB_SDK_ROOT || '';
      if (!/^sha256:[a-f0-9]{64}$/.test(image) || !path.isAbsolute(sdk))
        throw Error('Set MIA_LAB_IMAGE to the local image ID and MIA_LAB_SDK_ROOT to the SDK parent.');
      const previous = process.env.MIA_LAB_PREVIOUS_IMAGE;
      if (previous && !/^sha256:[a-f0-9]{64}$/.test(previous)) throw Error('Invalid previous image ID.');
      if (previous) env.MIA_LAB_PREVIOUS_IMAGE = previous;
      env.MIA_LAB_IMAGE = image;
      env.MIA_LAB_SDK_ROOT = sdk;
    }
    if (suite.id === 'installed-cycle') {
      const url = new URL(process.env.MIAOS_BASE_URL);
      if (
        url.protocol !== 'http:' ||
        url.hostname !== '127.0.0.1' ||
        url.href !== url.origin + '/' ||
        !url.port
      )
        throw Error('Use a disposable loopback instance with an explicit port.');
      verifyServer(home, url.port, process.env.MIA_LAB_SERVER_PID);
      env.MIAOS_BASE_URL = url.origin;
      env.MIAOS_BOT_BIN = path.join(home, '.local/bin/miaos-bot');
    }
    const result = require('node:child_process').spawnSync(suite.command.executable, suite.command.args, {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
    return;
  }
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
  if (!output) console.log('Running ' + available.length + ' suites');
  const runs = lab.enqueue(available.map((s) => s.id));
  await lab.pending;
  const records = new Map(lab.runs().map((r) => [r.id, r]));
  let passed = 0,
    failed = 0,
    skipped = 0;
  for (const run of runs) {
    const r = records.get(run.id);
    if (!r) throw Error('Missing result for ' + run.suiteId);
    if (output) {
      process.stdout.write(r.output);
      if (r.status !== 'passed') process.exitCode = 1;
      return;
    }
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
