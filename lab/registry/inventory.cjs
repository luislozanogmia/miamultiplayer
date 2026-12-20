'use strict';
const { execFileSync } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const isTest = (file) =>
  /(?:\.(?:test|spec)\.(?:mjs|cjs|js|ts|tsx|py)|(?:^|\/)test_[^\/]+\.py|(?:^|\/)(?:test-|verify-)[^\/]+\.(?:js|mjs|cjs|sh|ps1)|-smoke\.(?:cjs|mjs|js|py|sh))$/.test(
    file,
  );
// Discovery never grants permission to execute a newly found program.
function filesIn(root) {
  if (!fs.existsSync(path.join(root, '.git'))) return [];
  try {
    return execFileSync('git', ['-C', root, 'ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\0')
      .filter(
        (file) =>
          isTest(file) && !file.split('/').includes('node_modules') && fs.existsSync(path.join(root, file)),
      );
  } catch {
    return [];
  }
}
function area(file) {
  if (/^(lab\/(?!suites)|scripts\/linux-dev-display)/.test(file)) return 'machines';
  if (/speech|whisper|(?:^|\/)flow-|dictation|audio/.test(file)) return 'voice';
  if (/browser|sidebar-hover|ghost-/.test(file)) return 'browser';
  if (/automation|bot-|workflows?|scheduler/.test(file)) return 'automation';
  if (/package-|install|release-|windows-|deploy|updater/.test(file)) return 'release';
  return 'multiplayer';
}
function extraSuites({ root, sdkRoot, suites }) {
  const buckets = new Map();
  for (const [dir, prefix, fixedArea] of [
    [root, '', ''],
    [path.join(sdkRoot, 'mia_platform_sdk'), 'mia_platform_sdk/', 'sdk'],
    [path.join(sdkRoot, 'mia-browser-use'), 'mia-browser-use/', 'browser'],
  ]) {
    const known = new Set(suites.flatMap((s) => (s.files || []).map((f) => path.resolve(s.base || root, f))));
    for (const file of filesIn(dir)) {
      if (known.has(path.resolve(dir, file))) continue;
      const group = fixedArea || area(file);
      const folder = prefix.slice(0, -1) || file.split('/')[0];
      const id = 'inventory-' + group + '-' + folder;
      const name =
        {
          backend: 'Backend',
          frontend: 'Frontend',
          macos: 'Desktop',
          mia_platform_sdk: 'Platform SDK',
          'mia-browser-use': 'Browser Use',
          lab: 'Lab',
          scripts: 'Scripts',
          operations: 'Operations',
          modules: 'Modules',
        }[folder] || folder;
      if (!buckets.has(id))
        buckets.set(id, {
          id,
          name:
            name +
            ' · ' +
            {
              multiplayer: 'Multiplayer',
              release: 'Packaging',
              browser: 'Browser',
              sdk: 'Runtime',
              voice: 'Voice',
              machines: 'Machines',
              automation: 'Automation',
            }[group],
          area: group,
          tier: 'inventory',
          runnable: false,
          status: 'blocked',
          description: 'Discovered test files outside the executable suite registry.',
          reason: 'Inventory only. These files need a reviewed runner before the lab can execute them.',
          files: [],
        });
      buckets.get(id).files.push(prefix + file);
    }
  }
  return [...buckets.values()];
}
module.exports = { extraSuites, filesIn, isTest };
