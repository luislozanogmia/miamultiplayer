'use strict';
// Foreground only. No published ports, pulls, persistent user mounts or release tags.
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const image = process.env.MIA_LAB_IMAGE;
const previous = process.env.MIA_LAB_PREVIOUS_IMAGE;
const runtime = path.join(process.env.MIA_LAB_SDK_ROOT, 'mia_platform_sdk/runtime');
const commit = readFileSync(path.join(runtime, 'release.env'), 'utf8').match(
  /^MIA_COMMIT=['"]?([a-f0-9]{40})['"]?$/m,
)?.[1];
assert.ok(commit && /^sha256:[a-f0-9]{64}$/.test(image));
const uid = '1200042';
const name = 'mia-lab-' + randomUUID();
const budget = 180000;
const results = [];
const docker = (...args) =>
  execFileSync('docker', args, {
    encoding: 'utf8',
    timeout: 300000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const member = (cmd) => docker('exec', '-u', uid, name, 'sh', '-ec', cmd);
const app = '/home/mia/.local/share/miaos/app';
const now = () => Math.round(performance.now());
async function measure(volume, scenario, trial) {
  const start = now();
  const row = { trial, scenario, ready: false };
  results.push(row);
  try {
    docker(
      'run',
      '--pull=never',
      '--network=none',
      '--init',
      '-d',
      '--name',
      name,
      '--shm-size=1g',
      '--security-opt',
      'seccomp=' + path.join(runtime, 'container/seccomp.json'),
      '-v',
      volume + ':/home/mia',
      '-e',
      'MIA_RUN_UID=' + uid,
      '-e',
      'MIAOS_ORIGIN=https://stage.example.test',
      '-e',
      'INSTANCE_NAME=Lab',
      ['seed', 'rollback'].includes(scenario) ? previous : image,
    );
    row.launchMs = now() - start;
    let firstHealthy;
    while (now() - start < 300000) {
      try {
        member(
          'curl -fsS --max-time 2 http://127.0.0.1:4872/healthz >/dev/null && curl -fsS --max-time 2 http://127.0.0.1:4872/ | grep -iq "<html"',
        );
        firstHealthy ??= now();
        if (now() - firstHealthy >= 10000) break;
        await delay(500);
      } catch {
        firstHealthy = undefined;
        assert.equal(docker('inspect', '-f', '{{.State.Running}}', name), 'true');
        await delay(500);
      }
    }
    assert.ok(firstHealthy && now() - firstHealthy >= 10000);
    row.firstHealthyMs = firstHealthy - start;
    row.totalMs = now() - start;
    assert.ok(row.totalMs < 300000);
    if (scenario === 'seed') {
      member('echo keep > /home/mia/.lab-marker && test ! -L ' + app);
      member(
        'cd ' +
          app +
          '/backend && mkdir -p conversation-attachments workspace-artifacts && echo keep > conversation-attachments/file && echo keep > workspace-artifacts/file',
      );
      row.ready = true;
      return;
    }
    if (scenario === 'rollback') {
      assert.equal(member('cat ' + app + '/.mia-image-commit'), member('cat /opt/mia/app/.mia-image-commit'));
      member(
        'cd ' +
          app +
          '/backend && grep -qx after conversation-attachments/file && grep -qx keep workspace-artifacts/file',
      );
      row.ready = true;
      return;
    }
    assert.equal(member('cat /opt/mia/app/.mia-image-commit'), commit);
    member('test "$(command -v miaos-bot)" = /opt/mia/bin/miaos-bot && test -x /opt/mia/bin/miaos-desktop');
    member(
      'test ! -w /opt/mia/app && test -u /opt/mia/chrome-sandbox && test "$(stat -c %u /opt/mia/chrome-sandbox)" = 0',
    );
    member('test -x /home/mia/.local/share/miaos/hermes/hermes-agent/venv/bin/python');
    if (process.arch === 'x64') member('test -x /opt/mia/whisper/whisper-cli');
    if (scenario === 'upgrade') {
      member('grep -qx keep /home/mia/.lab-marker && test -s ' + app + '/.mia-image-commit');
      member(
        'cd /home/mia/.miaos/container-data && grep -qx keep conversation-attachments/file && grep -qx keep workspace-artifacts/file',
      );
      member('echo after > /home/mia/.miaos/container-data/conversation-attachments/file');
    } else if (scenario === 'fresh') {
      member('echo keep > /home/mia/.lab-marker');
      // Substitute an older release only in our generated test volume.
      member('cd /home/mia/.local/share/miaos && mkdir -p app/backend && echo old > app/.mia-image-commit');
    } else {
      member('grep -qx keep /home/mia/.lab-marker && grep -qx old ' + app + '/.mia-image-commit');
    }
    row.ready = true;
  } finally {
    console.log(JSON.stringify(row));
    try {
      docker('stop', '-t', '3', name);
    } finally {
      docker('rm', '-f', name);
    }
  }
}
async function run() {
  if (previous) {
    const volume = name + '-legacy';
    docker('volume', 'create', volume);
    try {
      await measure(volume, 'seed', 1);
      await measure(volume, 'upgrade', 1);
      await measure(volume, 'rollback', 1);
    } finally {
      docker('volume', 'rm', volume);
    }
  }
  for (let trial = 1; trial <= 3; trial++) {
    const volume = name + '-' + trial;
    docker('volume', 'create', volume);
    try {
      for (const scenario of ['fresh', 'migration', 'restart']) await measure(volume, scenario, trial);
    } finally {
      docker('volume', 'rm', volume);
    }
  }
}
run()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(() => {
    writeFileSync(path.join(process.env.HOME, 'install.json'), JSON.stringify({ budget, results }, null, 2));
    const rows = results.filter((r) => r.scenario !== 'seed');
    const pass = rows.length === (previous ? 11 : 9) && rows.every((r) => r.ready && r.totalMs <= budget);
    const scale = Math.max(budget, ...rows.map((r) => r.totalMs || 0));
    const chart = rows
      .map((r) => {
        const width = (ms) => (100 * (ms || 0)) / scale;
        return `<div><b>${r.scenario} · ${r.trial}</b><section>
      <i style="width:${width(r.launchMs)}%"></i><em style="width:${width(r.totalMs - r.launchMs)}%"></em>
      <u style="left:${width(budget)}%"></u></section><strong>${r.ready ? (r.totalMs / 1000).toFixed(1) + ' s' : 'Failed'}</strong></div>`;
      })
      .join('');
    writeFileSync(
      path.join(process.env.HOME, 'install.html'),
      `<!doctype html><meta charset="utf-8">
    <meta name="viewport" content="width=device-width"><title>Mia Lab · Personal image</title>
    <style>body{margin:5vw auto;width:90%;max-width:940px;font:14px system-ui;color:#151515}
    h1{font-size:clamp(26px,4vw,46px);letter-spacing:-.04em}div{display:grid;align-items:center;
    grid-template-columns:8em 1fr 5em;gap:1em;border-top:1px solid #ddd;padding:19px 0}
    section{background:#eee;display:flex;height:24px;position:relative}i{background:#111}em{background:#888}
    u{position:absolute;top:-4px;bottom:-4px;border-left:1px dashed}strong{text-align:right}p{line-height:1.6}</style>
    MIA LAB / PREPARED IMAGE<h1>Personal Mia · ${pass ? 'Passed' : 'Incomplete or over budget'}</h1>
    <p>Black shows Docker launch. Gray shows time to health and app HTML. The line marks 180 seconds.</p>
    ${chart}<p>Migration uses a simulated old directory. Upgrade uses a previous image when supplied.
    Excludes image preparation, Hub scheduling and team services. Includes 10 seconds of stable health, sampled every 500 ms.</p>`,
    );
    if (!pass) process.exitCode = 1;
  });
