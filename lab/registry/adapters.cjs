'use strict';
const path = require('node:path');
const fs = require('node:fs');
const groups = require('./groups.json');
function register(specs, root, sdkRoot) {
  const add = (id, name, area, files, opts = {}) =>
    specs.push({
      id,
      name,
      area,
      files,
      base: root,
      tier: 'integration',
      runtime: process.execPath,
      prefix: ['--test', '--test-concurrency=2'],
      description: name + ' checks in an isolated local test profile.',
      ...opts,
    });
  for (const group of groups) {
    const bridge = group.owner === 'bridge';
    const base = bridge ? path.join(sdkRoot, 'mia-browser-use') : group.owner === 'sdk' ? sdkRoot : root;
    const files = group.files.map((f) => (bridge ? f.replace(/^mia-browser-use\//, '') : f));
    add('checks-' + group.id, group.name, group.area, files, {
      base,
      ...(bridge
        ? {
            runtime: process.env.MIA_LAB_PYTHON || 'python3',
            prefix: ['-m', 'pytest', '-q', '-p', 'no:cacheprovider'],
            pytest: true,
          }
        : {}),
    });
  }
  add('browser-display-linux', 'Linux browser display authorization', 'browser', ['backend/browser-display-linux.test.mjs'], {
    blocked: process.platform === 'linux' ? '' : 'Requires Linux private-display ownership and Unix sockets.',
  });
  const sdk = path.resolve(sdkRoot, 'mia_platform_sdk');
  const queueReady = ['cli/src/member-tasks.mjs', 'machine/src/member-apps.mjs'].every(name => {
    const file = path.join(sdk, name);
    return fs.existsSync(file) && fs.realpathSync(file).startsWith(fs.realpathSync(sdk) + path.sep);
  });
  add('sdk-member-dispatch', 'Linked app wake and member isolation', 'automation',
    ['lab/suites/platform/member-dispatch.test.cjs'], {
      prefix: [], args: [sdk],
      blocked: process.platform !== 'linux' || !queueReady
        ? 'Requires Linux and the Platform SDK member queue and proxy.' : '',
    });
  const supervisor = path.join(sdk, 'machine/src/idle-supervisor.mjs');
  const ready = process.platform === 'linux' && fs.existsSync(supervisor)
    && fs.realpathSync(supervisor).startsWith(fs.realpathSync(sdk) + path.sep);
  add('sdk-maintenance-roundtrip', 'Mia maintenance socket and SDK probe', 'machines',
    ['lab/suites/platform/maintenance.test.cjs'], {
      prefix: [], args: [supervisor],
      blocked: ready ? '' : 'Requires Linux and the Platform SDK idle supervisor.',
    });
  const brokerReady = ['broker.mjs', 'http.mjs'].every((name) => {
    const file = path.join(sdk, 'delegation/runtime', name);
    return fs.existsSync(file) && fs.realpathSync(file).startsWith(fs.realpathSync(sdk) + path.sep);
  });
  add('sdk-delegation-roundtrip', 'Personal Mia delegation round trip', 'sdk',
    ['lab/suites/platform/delegation.test.cjs'], {
      prefix: [],
      args: [sdk, root],
      blocked: process.platform !== 'linux' || !brokerReady
        ? 'Requires Linux and the matching Platform SDK delegation broker.'
        : '',
    });
  const python = process.env.MIA_LAB_PYTHON || 'python3';
  const hermes = process.env.MIA_TEST_HERMES_SOURCE;
  const pinned = hermes && path.isAbsolute(hermes) && fs.existsSync(path.join(hermes, 'hermes_cli'));
  const requiresHermes = pinned
    ? ''
    : 'Set MIA_TEST_HERMES_SOURCE to the disposable pinned Hermes source and MIA_LAB_PYTHON to its interpreter.';
  const py = (id, name, file, blocked = '', args = []) =>
    add(id, name, 'browser', [file], {
      runtime: python,
      prefix: [],
      blocked,
      args,
      hermes: pinned ? hermes : undefined,
    });
  py('worker-denials', 'Worker denial handling', 'backend/browser-work-hermes-denials.test.py');
  py(
    'worker-profile',
    'Worker profile and schema',
    'backend/browser-work-hermes-profile.test.py',
    requiresHermes,
  );
  py(
    'worker-policy',
    'Worker policy',
    'backend/browser-work-hermes.test.py',
    requiresHermes,
    pinned ? [hermes] : [],
  );
  py(
    'worker-scheduler',
    'Worker scheduling',
    'operations/browser-multiplayer/worker-scheduler.test.py',
    requiresHermes,
  );
  py(
    'copy-status',
    'Rendered copy status',
    'frontend/copy-status.browser.test.py',
    process.env.MIA_LAB_PYTHON ? '' : 'Select a Python interpreter with Playwright using MIA_LAB_PYTHON.',
  );
  add('platform-map', 'Platform map coverage', 'multiplayer', ['backend/verify-platform-map-coverage.js'], {
    prefix: [],
    tier: 'quick',
  });
  // External source checks are opt-in. Only these fixed files can run.
  const hub = process.env.MIA_LAB_HUB_ROOT;
  const site = process.env.MIA_LAB_SITE_ROOT;
  if (hub && path.isAbsolute(hub)) {
    add('hub-phone-retirement', 'Hub phone retirement', 'multiplayer',
      ['test/remote-retired.test.mjs'], { base: hub });
    add('hub-edge-health', 'Hub application readiness', 'release',
      ['test/front-health.test.mjs'], { base: hub });
    add('hub-edge-config', 'Offline edge configuration', 'release',
      ['infrastructure/test_pq_edge_config.py'], { base: hub, runtime: python, prefix: ['-B'] });
  }
  if (site && path.isAbsolute(site))
    add('site-phone-retirement', 'Phone notice and browser storage cleanup', 'multiplayer',
      ['tests/phone-retired.test.mjs'], { base: site });
  const electron = path.join(root, 'macos/node_modules/electron/dist/electron');
  const desktopReady =
    process.platform === 'linux' && fs.existsSync(electron) && process.env.MIA_LAB_ELECTRON === '1';
  for (const [id, name, file] of [
    ['address', 'App addresses', 'macos/scripts/app-address-smoke.cjs'],
    ['sandbox', 'App sandbox', 'macos/scripts/app-sandbox-smoke.cjs'],
    ['attachment', 'Browser attachments', 'macos/scripts/browser-attachment-electron-smoke.cjs'],
    ['native', 'Native browser ownership', 'operations/browser-multiplayer/native-smoke.cjs'],
  ])
    add('desktop-' + id, name, 'browser', [file], {
      tier: 'experience',
      runtime: 'xvfb-run',
      prefix: ['-a', electron],
      blocked: desktopReady ? '' : 'Requires Linux, installed Electron, Xvfb and MIA_LAB_ELECTRON=1.',
    });
  const browser = path.join(root, 'lab/suites/browser');
  add('browser-capture', 'Capture browser frames', 'browser', ['frames/run.sh'], {
    base: browser,
    tier: 'performance',
    experience: true,
    runtime: 'bash',
    prefix: [],
    blocked:
      /^:\d+$/.test(process.env.MIA_SOURCE_DISPLAY || '') && fs.existsSync(process.env.MIA_SOURCE_AUTH || '')
        ? ''
        : 'Set MIA_SOURCE_DISPLAY and MIA_SOURCE_AUTH for the dedicated display.',
  });
  add('browser-panes', 'Capture pane transitions', 'browser', ['frames/panes.cjs'], {
    base: browser,
    tier: 'performance',
    experience: true,
    runtime: 'xvfb-run',
    prefix: ['-a', '-s', '-screen 0 1700x1250x24 -nolisten tcp', process.execPath],
  });
  const secretModule = pinned && path.join(hermes, 'hermes_cli/mia_process_secrets.py');
  add(
    'broker-smoke',
    'Google broker bootstrap',
    'multiplayer',
    ['backend/google-broker-bootstrap-smoke.py'],
    {
      tier: 'experience',
      runtime: python,
      prefix: [],
      hermes,
      args: ['backend/mia-google-workspace-mcp.py', secretModule || ''],
      blocked:
        secretModule && fs.existsSync(secretModule)
          ? ''
          : 'Requires the patched Hermes source and its interpreter.',
    },
  );
  add('rollout-report', 'Team rollout evidence', 'release', ['lab/reports/rollout.cjs'], {
    tier: 'experience',
    manual: true,
    prefix: [],
    description: 'Check three upgrade and rollback pairs against the 180-second team budget.',
    blocked: 'Run the manual Lab suite with an offline rollout.json in the output home.',
  });
  add('personal-install', 'Personal image readiness', 'release', ['lab/suites/platform/install.test.cjs'], {
    tier: 'experience',
    manual: true,
    prefix: [],
    blocked: 'Run the manual Lab suite on an isolated Docker worker with a prepared image.',
  });
  // Only the foreground CLI can opt in to the installed profile or receive stdin.
  for (const [id, name, file, runtime] of [
    ['installed-checks', 'Installed app verification', 'scripts/verify-local-install.sh', 'bash'],
    ['installed-cycle', 'Installed provider cycle', 'scripts/test-local-cycle.mjs', process.execPath],
  ])
    add(id, name, 'release', [file], {
      tier: 'experience',
      runtime,
      prefix: [],
      manual: true,
      blocked:
        'Use the lab CLI with a disposable installation. The provider cycle also requires a key on stdin.',
    });
  add('windows-uninstall', 'Windows uninstaller', 'release', ['macos/scripts/test-windows-uninstaller.ps1'], {
    tier: 'experience',
    runtime: 'powershell.exe',
    prefix: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'],
    blocked:
      process.platform === 'win32' && process.env.MIA_LAB_WINDOWS_SANDBOX === '1'
        ? ''
        : 'Only available in the manual Windows sandbox.',
  });
}
module.exports = { register };
