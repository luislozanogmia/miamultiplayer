'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { extraSuites, isTest } = require('./inventory.cjs');

// Execution is a closed registry: API callers can select IDs, never commands or paths.
function discover({
  root,
  sdkRoot = process.env.MIA_LAB_SDK_ROOT || path.join(os.homedir(), 'Documents/mia-sdk'),
}) {
  const node = process.execPath;
  const specs = [];
  function unit(id, name, area, tier, base, files, description, runtime = node, prefix = ['--test']) {
    specs.push({ id, name, area, tier, description, base, files, runtime, prefix });
  }
  unit(
    'browser-contracts',
    'Browser surface contracts',
    'browser',
    'quick',
    root,
    [
      'lab/suites/browser/build.test.cjs',
      'lab/suites/browser/wheel.test.cjs',
      'lab/suites/browser/frames.test.cjs',
    ],
    'Shipped browser bundle, exact wheel transport and sampled-frame pass gates.',
  );
  unit(
    'browser-ui',
    'Browser controls',
    'browser',
    'quick',
    root,
    [
      'frontend/browser-split-view.test.mjs',
      'frontend/browser-toolbar-ui.test.mjs',
      'frontend/native-browser-snapshot.test.mjs',
    ],
    'Browser toolbar and pane wiring against the checked-out frontend.',
  );
  unit(
    'browser-desktop',
    'Desktop browser ownership',
    'browser',
    'integration',
    root,
    [
      'macos/src/browser.test.cjs',
      'macos/src/browser-split.test.cjs',
      'macos/src/browser-actor.test.cjs',
      'macos/src/browser-actors.test.cjs',
      'macos/src/browser-work-broker.test.cjs',
      'macos/src/browser-work-dispatch.test.cjs',
      'macos/src/browser-actor-diagnostics.test.cjs',
      'macos/src/browser-bind-denial-diagnostics.test.cjs',
      'macos/src/browser-attachment-auth.test.cjs',
    ],
    'Native browser ownership, actors and private transport with Electron boundary doubles and local fixture sockets.',
  );
  unit(
    'browser-work-ui',
    'Browser agent workflow',
    'browser',
    'quick',
    root,
    [
      'frontend/browser-work.test.cjs',
      'frontend/browser-work-refresh.test.cjs',
      'frontend/browser-work-outcome.test.cjs',
      'frontend/browser-work-presence.test.cjs',
      'frontend/browser-work-proposal.test.cjs',
      'frontend/browser-open-for-bot.test.mjs',
      'frontend/browser-agent-lifecycle.test.mjs',
      'frontend/browser-omnibox.test.mjs',
      'frontend/native-browser-cover.test.mjs',
      'frontend/sidebar-hover-drawer.test.mjs',
    ],
    'Browser agent proposals, recovery, lifecycle and sidebar drawer contracts.',
  );
  unit(
    'browser-backend',
    'Browser backend transport',
    'browser',
    'integration',
    root,
    [
      'backend/browser-viewer.test.mjs',
      'backend/browser-display-admission.test.mjs',
      'backend/browser-work.test.mjs',
      'backend/browser-context-note.test.mjs',
      'backend/browser-actor.test.mjs',
      'backend/browser-work-desktop-client.test.mjs',
      'backend/browser-work-worker-broker.test.mjs',
    ],
    'Browser coordinator, viewer and actor fixtures; no production browser session.',
  );
  unit(
    'release-contracts',
    'Linux packaging contracts',
    'release',
    'quick',
    root,
    ['macos/scripts/package-linux.test.cjs', 'macos/scripts/package-protocol.test.cjs'],
    'Static package metadata and disposable staging fixtures. Does not build, sign, deploy or publish a release.',
  );
  unit(
    'release-profile',
    'Release profile contracts',
    'release',
    'quick',
    root,
    ['backend/release-profile.test.mjs'],
    'Environment isolation and release-profile boundary fixtures; no release actions.',
  );
  unit(
    'voice-contracts',
    'Voice and dictation',
    'voice',
    'quick',
    root,
    ['frontend/flow-voice.test.mjs', 'frontend/dictation.test.mjs', 'frontend/flow-mode-setting.test.mjs'],
    'Voice UI contracts; does not claim microphone, model or audio playback acceptance.',
  );
  unit(
    'multiplayer-ui',
    'Multiplayer UI',
    'multiplayer',
    'quick',
    root,
    [
      'frontend/shared-space.test.mjs',
      'frontend/workspace-switching.test.mjs',
      'frontend/hub-mention-roster.test.mjs',
    ],
    'Shared-space, workspace switching and roster regressions.',
  );
  unit(
    'multiplayer-state',
    'Conversation state',
    'multiplayer',
    'integration',
    root,
    [
      'backend/conversation-state.test.mjs',
      'backend/conversation-authorization.test.mjs',
      'backend/conversation-realtime.test.mjs',
    ],
    'Local conversation state and authorization fixtures. May require installed backend dependencies.',
  );
  unit(
    'automation-contracts',
    'Automation review',
    'automation',
    'quick',
    root,
    [
      'frontend/automation-app-review.test.mjs',
      'frontend/automation-proposal-card.test.mjs',
      'frontend/automations-board.test.mjs',
    ],
    'Automation proposals and review contracts; no live automation is executed.',
  );
  // The contract, client and broker can land independently in the adjacent SDK.
  for (const part of ['contract', 'client', 'broker', 'research']) {
    const file = `mia_platform_sdk/delegation/test/${part}.test.mjs`;
    if (!fs.existsSync(path.join(sdkRoot, file))) continue;
    unit(
      `sdk-delegation-${part}`,
      `Platform SDK · Delegation ${part}`,
      'sdk',
      'integration',
      sdkRoot,
      [file],
      'Check the installed SDK delegation component using synthetic accounts.',
    );
  }
  const queueTests = ['cli', 'machine'].map(part => `mia_platform_sdk/${part}/test/member-tasks.test.mjs`)
    .filter(file => fs.existsSync(path.join(sdkRoot, file)));
  if (queueTests.length) unit('sdk-member-tasks', 'Platform SDK · Scheduled app queue', 'sdk',
    'integration', sdkRoot, queueTests, 'Check member-owned task claims and completion receipts.');
  // SDK activity and the host helper may land separately. Never execute
  // arbitrary files just because they appear in a sibling checkout.
  const maintenance = [
    'front/test/idle-input.test.mjs',
    'front/test/maintenance.test.mjs',
    'machine/test/activity-bootstrap.test.mjs',
    'machine/test/idle-supervisor.test.mjs',
    'machine/test/maintenance-control.test.mjs',
    'machine/test/maintenance-store.test.mjs',
    'machine/test/maintenance-helper.test.mjs',
  ].map((name) => 'mia_platform_sdk/' + name).filter((name) => fs.existsSync(path.join(sdkRoot, name)));
  if (maintenance.length) unit(
    'sdk-maintenance', 'Platform SDK · Idle and maintenance', 'machines',
    'integration', sdkRoot, maintenance, 'Private input, workload coverage and host maintenance checks.',
  );
  unit(
    'sdk-cli',
    'SDK app CLI',
    'sdk',
    'integration',
    sdkRoot,
    ['mia_platform_sdk/cli/test/cli.test.mjs'],
    'Creates disposable local starter apps and checks their launcher contract.',
  );
  unit(
    'sdk-front',
    'SDK front gateway',
    'sdk',
    'integration',
    sdkRoot,
    ['mia_platform_sdk/front/test/front.test.mjs', 'mia_platform_sdk/front/test/activity.test.mjs'],
    'Gateway requests against local fixture backends and fixture signing keys.',
  );
  unit(
    'sdk-machine',
    'SDK machine contracts',
    'machines',
    'integration',
    sdkRoot,
    ['mia_platform_sdk/machine/test/machine.test.mjs'],
    'Disposable local app and machine fixtures; does not provision a VM.',
  );
  unit(
    'browser-use',
    'Browser-use transport',
    'browser',
    'integration',
    sdkRoot,
    ['mia-browser-use/tests/test_page_context.py', 'mia-browser-use/tests/test_in_app_browser_transport.py'],
    'Python unittest transport against the local mock browser server.',
    process.env.MIA_LAB_PYTHON || 'python3',
    ['-m', 'unittest', 'discover', '-s', 'tests', '-p'],
  );
  // Python discovery is fixed to these two files and runs with the package as cwd.
  const py = specs.at(-1);
  py.base = path.join(sdkRoot, 'mia-browser-use');
  py.files = ['tests/test_page_context.py', 'tests/test_in_app_browser_transport.py'];
  py.python = true;
  specs.push({
    id: 'browser-report',
    name: 'Browser frame report',
    area: 'browser',
    tier: 'performance',
    description:
      'Re-evaluate the recorded trace using the existing frame-delivery gates; does not capture a fresh run.',
    base: root,
    files: [
      'lab/suites/browser/frames/compare.cjs',
      ...(process.env.MIA_LAB_FRAMES ? [] : ['lab/suites/browser/frames/trace.json']),
    ],
    runtime: node,
    prefix: [],
    report: true,
  });
  specs.push({
    id: 'browser-experience',
    name: 'Real browser wheel acceptance',
    area: 'browser',
    tier: 'experience',
    description: '18 wheel samples and pane controls in an explicitly isolated loopback Mia profile.',
    base: root,
    files: ['lab/suites/browser/verify.cjs'],
    runtime: node,
    prefix: [],
    experience: true,
  });
  for (const [id, name, area, tier, reason] of [
    [
      'shared-services',
      'Private shared services',
      'multiplayer',
      'integration',
      'Private shared-services checkout and an authorized local fixture adapter are not configured.',
    ],
    [
      'voice-experience',
      'Live microphone and voice',
      'voice',
      'experience',
      'Requires explicit local microphone, playback and provider setup; no unattended adapter is configured.',
    ],
    [
      'machine-lifecycle',
      'VM lifecycle',
      'machines',
      'experience',
      'Provisioning and remote machine mutations are blocked in this local runner.',
    ],
    [
      'linux-release',
      'Linux release gates',
      'release',
      'release',
      'Build, signing, publication and deployment require a separate approved release workflow.',
    ],
  ])
    specs.push({ id, name, area, tier, description: reason, base: root, files: [], blocked: reason });

  require('./adapters.cjs').register(specs, root, sdkRoot);
  const discovered = specs.map((spec) => {
    let reason = spec.blocked || '';
    const found = spec.files.filter((file) => {
      const full = path.resolve(spec.base, file);
      try {
        return (
          fs.statSync(full).isFile() &&
          fs.realpathSync(full).startsWith(fs.realpathSync(spec.base) + path.sep)
        );
      } catch {
        return false;
      }
    });
    if (!reason && found.length !== spec.files.length)
      reason = 'Missing source files: ' + spec.files.filter((f) => !found.includes(f)).join(', ');
    if (spec.id === 'release-contracts') {
      try {
        require.resolve('@electron/packager', { paths: [path.join(root, 'macos')] });
      } catch {
        reason =
          'Packaging test dependency @electron/packager is missing; install the locked macos dependencies first.';
      }
    }
    if (spec.report && process.env.MIA_LAB_FRAMES && !fs.existsSync(process.env.MIA_LAB_FRAMES))
      reason = 'Configured MIA_LAB_FRAMES evidence file is missing.';
    if (spec.experience) {
      let safe = false;
      try {
        const url = new URL(process.env.MIA_VIEWER_URL);
        safe =
          url.protocol === 'http:' &&
          url.hostname === '127.0.0.1' &&
          url.pathname === '/' &&
          !url.username &&
          !url.password &&
          !url.search &&
          !url.hash;
      } catch {}
      if (process.env.MIA_LAB_ISOLATED !== '1' || !safe)
        reason =
          'Set MIA_LAB_ISOLATED=1 and MIA_VIEWER_URL=http://127.0.0.1:<port>/ for a disposable profile with the fixture already open.';
    }
    const command = spec.report
      ? [
          spec.runtime,
          [
            path.join(__dirname, '../reports/report.cjs'),
            path.join(root, 'lab/suites/browser/frames/compare.cjs'),
            process.env.MIA_LAB_FRAMES || path.join(root, 'lab/suites/browser/frames/trace.json'),
          ],
        ]
      : spec.python
        ? [
            spec.runtime,
            ['-m', 'unittest', ...spec.files.map((f) => f.replaceAll('/', '.').replace(/\.py$/, ''))],
          ]
        : [spec.runtime, [...(spec.prefix || []), ...spec.files, ...(spec.args || [])]];
    return {
      ...spec,
      registeredFiles: spec.files,
      files: found,
      runnable: !reason,
      status: reason ? 'blocked' : 'ready',
      reason,
      command: { executable: command[0], args: command[1], cwd: spec.base },
    };
  });
  return [...discovered, ...extraSuites({ root, sdkRoot, suites: discovered })];
}
function publicSuite({ id, name, area, tier, description, status, reason, files, runnable }) {
  return {
    id,
    name,
    area,
    tier,
    description,
    status,
    reason,
    files,
    testFiles: files.filter(isTest),
    runnable,
  };
}
module.exports = { discover, publicSuite };
