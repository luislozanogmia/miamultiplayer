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
  // Keep interactive release and provider checks visible without giving the web runner credentials.
  for (const [id, name, area, files, reason] of [
    [
      'desktop-smoke',
      'Electron desktop smoke checks',
      'browser',
      [
        'macos/scripts/app-address-smoke.cjs',
        'macos/scripts/app-sandbox-smoke.cjs',
        'macos/scripts/browser-attachment-electron-smoke.cjs',
        'operations/browser-multiplayer/native-smoke.cjs',
      ],
      'Needs a dedicated Electron display and disposable profile.',
    ],
    [
      'broker-smoke',
      'Google broker bootstrap',
      'multiplayer',
      ['backend/google-broker-bootstrap-smoke.py'],
      'Requires the isolated broker environment.',
    ],
    [
      'installed-checks',
      'Installed app verification',
      'release',
      ['scripts/test-local-cycle.mjs', 'scripts/verify-local-install.sh'],
      'Requires a separately prepared installation and interactive credentials.',
    ],
  ])
    add(id, name, area, files, { tier: 'experience', blocked: reason });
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
