import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const YAML = require('yaml');
const {
  MIAOS_AGENT_HERMES_PROFILE,
  MIAOS_AGENT_GOOGLE_HERMES_PROFILE,
  MIAOS_BOT_HERMES_PROFILE,
  MIAOS_BOT_GOOGLE_HERMES_PROFILE,
  MIAOS_BOT_APPS_HERMES_PROFILE,
  MIAOS_BOT_GOOGLE_APPS_HERMES_PROFILE,
  MCP_APP_PROFILES,
  botProfileFor,
  CLAUDE_SUBSCRIPTION_PLUGIN,
  CLAUDE_SUBSCRIPTION_PLUGIN_SOURCE,
  GHOST_FIRST_PLUGIN,
  ASK_BEFORE_DO_PLUGIN,
  COPIES_PLUGIN,
  COPIES_TOOLSET,
  PRE_REASONING_PLUGIN,
  PRE_REASONING_TOOLSET,
  PROVIDER_LIMITS_PLUGIN,
  GOOGLE_WORKSPACE_MCP_SERVER,
  GOOGLE_WORKSPACE_MCP_TOOLS,
  googleWorkspaceToolsConfigured,
  provisionBundledPlugin,
  provisionHermesRuntimeProfiles,
  setHermesProfileModel,
} = require('./hermes-bot-profile');

test('the scheduler home gets the Claude provider too, since scheduled jobs run from it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-scheduler-plugin-'));
  try {
    provisionHermesRuntimeProfiles({ profilesRoot: path.join(root, 'profiles') });
    const installed = path.join(root, 'plugins', CLAUDE_SUBSCRIPTION_PLUGIN);
    assert.equal(
      fs.readFileSync(path.join(installed, 'plugin.yaml'), 'utf8'),
      fs.readFileSync(path.join(CLAUDE_SUBSCRIPTION_PLUGIN_SOURCE, 'plugin.yaml'), 'utf8')
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// The owner's MCP apps reach a bot only through the two "apps" bot profiles,
// which server.js picks only when the owner is the one asking. The plain bot
// profiles, used for everyone else, never carry them.
test('MCP apps go to Mia and the bots\' apps profiles only, never the plain bot profiles', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-bot-apps-'));
  const profilesRoot = path.join(root, 'profiles');
  const previous = process.env.MIAOS_MCP_APPS_FILE;
  process.env.MIAOS_MCP_APPS_FILE = path.join(root, 'mcp-apps.json');
  try {
    const store = require('./mcp-apps').createMcpAppsStore(process.env.MIAOS_MCP_APPS_FILE);
    store.add({ name: 'Attio', url: 'https://mcp.attio.com/mcp', auth: 'oauth' });
    const result = provisionHermesRuntimeProfiles({ profilesRoot });
    assert.equal(result.appsBot.profile, MIAOS_BOT_APPS_HERMES_PROFILE);
    assert.equal(result.googleAppsBot.profile, MIAOS_BOT_GOOGLE_APPS_HERMES_PROFILE);
    const config = (profile) => YAML.parse(fs.readFileSync(path.join(profilesRoot, profile, 'config.yaml'), 'utf8'));
    const servers = (profile) => Object.keys(config(profile).mcp_servers || {});
    assert.deepEqual(servers(MIAOS_BOT_HERMES_PROFILE), []);
    assert.deepEqual(servers(MIAOS_BOT_GOOGLE_HERMES_PROFILE).filter((name) => name.startsWith('u_')), []);
    assert.deepEqual(servers(MIAOS_BOT_APPS_HERMES_PROFILE), ['u_attio']);
    assert.ok(servers(MIAOS_BOT_GOOGLE_APPS_HERMES_PROFILE).includes('u_attio'));
    assert.ok(servers(MIAOS_AGENT_HERMES_PROFILE).includes('u_attio'));
    assert.equal(config(MIAOS_BOT_APPS_HERMES_PROFILE).mcp_servers.u_attio.url, 'https://mcp.attio.com/mcp');
    // Same bot posture as the plain profiles: no delegation, no bot editing.
    for (const profile of [MIAOS_BOT_APPS_HERMES_PROFILE, MIAOS_BOT_GOOGLE_APPS_HERMES_PROFILE]) {
      assert.deepEqual(config(profile).agent.disabled_toolsets, ['delegation']);
      assert.equal(config(profile).security, undefined);
    }
    assert.equal(botProfileFor({}), MIAOS_BOT_HERMES_PROFILE);
    assert.equal(botProfileFor({ google: true }), MIAOS_BOT_GOOGLE_HERMES_PROFILE);
    assert.equal(botProfileFor({ apps: true }), MIAOS_BOT_APPS_HERMES_PROFILE);
    assert.equal(botProfileFor({ google: true, apps: true }), MIAOS_BOT_GOOGLE_APPS_HERMES_PROFILE);
    // The first profile holds the sign-ins; bots' apps profiles share them.
    assert.equal(MCP_APP_PROFILES[0], MIAOS_AGENT_HERMES_PROFILE);
    assert.ok(MCP_APP_PROFILES.includes(MIAOS_BOT_APPS_HERMES_PROFILE));
    assert.equal(MCP_APP_PROFILES.includes(MIAOS_BOT_HERMES_PROFILE), false);
    assert.equal(MCP_APP_PROFILES.includes(MIAOS_BOT_GOOGLE_HERMES_PROFILE), false);
  } finally {
    if (previous === undefined) delete process.env.MIAOS_MCP_APPS_FILE; else process.env.MIAOS_MCP_APPS_FILE = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Hermes may reserialize a Mia-owned apps profile without making it unsafe to reprovision', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-profile-provenance-'));
  const profilesRoot = path.join(root, 'profiles');
  const workspaceDir = path.join(root, 'workspace');
  const profileDir = path.join(profilesRoot, MIAOS_BOT_APPS_HERMES_PROFILE);
  const configPath = path.join(profileDir, 'config.yaml');
  try {
    provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir });
    const marker = path.join(profileDir, 'MIAOS_PROFILE_PROVENANCE.json');
    assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).profile, MIAOS_BOT_APPS_HERMES_PROFILE);
    assert.equal(setHermesProfileModel(MIAOS_BOT_APPS_HERMES_PROFILE,
      { provider: 'openai-codex', model: 'gpt-5.6-luna' }, { profilesRoot }), true);
    const hermesRewrite = () => fs.writeFileSync(configPath, YAML.stringify(YAML.parse(fs.readFileSync(configPath, 'utf8'))));
    hermesRewrite();
    assert.doesNotMatch(fs.readFileSync(configPath, 'utf8'), /^# Managed by Mia/);
    assert.doesNotThrow(() => provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir }));
    assert.equal(YAML.parse(fs.readFileSync(configPath, 'utf8')).model.default, 'gpt-5.6-luna');

    hermesRewrite();
    assert.equal(setHermesProfileModel(MIAOS_BOT_APPS_HERMES_PROFILE,
      { provider: 'deepseek', model: 'deepseek-flash' }, { profilesRoot }), true);
    assert.match(fs.readFileSync(configPath, 'utf8'), /^# Managed by Mia/);
    assert.equal(YAML.parse(fs.readFileSync(configPath, 'utf8')).model.default, 'deepseek-flash');

    fs.writeFileSync(configPath, 'model: mine\n');
    assert.throws(() => provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir }), /refusing to overwrite unmanaged Hermes profile/);
    assert.equal(setHermesProfileModel(MIAOS_BOT_APPS_HERMES_PROFILE,
      { provider: 'deepseek', model: 'deepseek-flash' }, { profilesRoot }), false);
    assert.equal(fs.readFileSync(configPath, 'utf8'), 'model: mine\n');

    fs.writeFileSync(configPath, '# Managed by Mia. Runtime permissions are app-owned.\n');
    const outside = path.join(root, 'outside-marker');
    const markerContent = fs.readFileSync(marker, 'utf8');
    fs.writeFileSync(outside, markerContent);
    fs.unlinkSync(marker);
    fs.symlinkSync(outside, marker);
    assert.throws(() => provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir }),
      /refusing to replace unexpected Hermes profile provenance/);
    assert.equal(fs.readFileSync(outside, 'utf8'), markerContent);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('changed bundled security plugins replace their earlier installed code', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-security-plugin-upgrade-'));
  try {
    for (const [name, previous] of [['mia-copies', '0.1.0'], ['mia-ask-before-do', '0.2.11']]) {
      const installed = path.join(root, 'plugins', name);
      fs.mkdirSync(installed, { recursive: true });
      fs.writeFileSync(path.join(installed, 'MIAOS_PLUGIN_PROVENANCE.json'),
        JSON.stringify({ plugin: name, source: 'miamultiplayer backend/hermes-plugins', version: previous }));
      fs.writeFileSync(path.join(installed, '__init__.py'), '# old code');
      provisionBundledPlugin(root, name);
      const bundled = path.join(path.dirname(new URL(import.meta.url).pathname), 'hermes-plugins', name);
      assert.equal(fs.readFileSync(path.join(installed, '__init__.py'), 'utf8'),
        fs.readFileSync(path.join(bundled, '__init__.py'), 'utf8'));
      assert.notEqual(JSON.parse(fs.readFileSync(path.join(installed, 'MIAOS_PLUGIN_PROVENANCE.json'), 'utf8')).version, previous);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Hermes profile-local shell guard copy remains trusted only while its contents match Mia', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-local-guard-'));
  const profilesRoot = path.join(root, 'profiles');
  const workspaceDir = path.join(root, 'workspace');
  const profileDir = path.join(profilesRoot, MIAOS_BOT_APPS_HERMES_PROFILE);
  const configPath = path.join(profileDir, 'config.yaml');
  const localGuard = path.join(profileDir, 'miaos-shell-guard.sh');
  try {
    provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir });
    const config = YAML.parse(fs.readFileSync(configPath, 'utf8'));
    fs.copyFileSync(config.terminal.shell_init_files[0], localGuard);
    config.terminal.shell_init_files = [localGuard];
    fs.writeFileSync(configPath, YAML.stringify(config));
    assert.doesNotThrow(() => provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir }));
    const restored = YAML.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(restored.terminal.shell_init_files[0], path.join(root, 'miaos-shell-guard.sh'));

    restored.terminal.shell_init_files = [localGuard];
    fs.writeFileSync(configPath, YAML.stringify(restored));
    fs.writeFileSync(localGuard, '# changed guard\n');
    assert.throws(() => provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir }),
      /refusing to overwrite unmanaged Hermes profile/);

    fs.copyFileSync(path.join(root, 'miaos-shell-guard.sh'), localGuard);
    restored.terminal.shell_init_files = [localGuard, path.join(profileDir, 'extra.sh')];
    fs.writeFileSync(configPath, YAML.stringify(restored));
    assert.throws(() => provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir }),
      /refusing to overwrite unmanaged Hermes profile/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// Hermes gives every profile its full default tools, so bots lose only
// delegation: they don't hand work to background subagents. Mia keeps it.
test('bots cannot delegate to background subagents; Mia can', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-delegation-'));
  const profilesRoot = path.join(root, 'profiles');
  try {
    provisionHermesRuntimeProfiles({ profilesRoot });
    const disabled = (profile) => YAML.parse(fs.readFileSync(path.join(profilesRoot, profile, 'config.yaml'), 'utf8')).agent.disabled_toolsets;
    assert.deepEqual(disabled(MIAOS_BOT_HERMES_PROFILE), ['delegation']);
    assert.deepEqual(disabled(MIAOS_BOT_GOOGLE_HERMES_PROFILE), ['delegation']);
    assert.deepEqual(disabled(MIAOS_AGENT_HERMES_PROFILE), []);
    assert.deepEqual(disabled(MIAOS_AGENT_GOOGLE_HERMES_PROFILE), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('bot profiles get the copies tools, with delegation still off; Mia\'s profiles do not', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-copies-'));
  const profilesRoot = path.join(root, 'profiles');
  try {
    provisionHermesRuntimeProfiles({ profilesRoot });
    for (const [profile, copies] of [[MIAOS_BOT_HERMES_PROFILE, true], [MIAOS_BOT_GOOGLE_HERMES_PROFILE, true],
      [MIAOS_AGENT_HERMES_PROFILE, false], [MIAOS_AGENT_GOOGLE_HERMES_PROFILE, false]]) {
      const config = YAML.parse(fs.readFileSync(path.join(profilesRoot, profile, 'config.yaml'), 'utf8'));
      assert.equal(config.toolsets.includes(COPIES_TOOLSET), copies, profile);
      assert.equal(config.plugins.enabled.includes(COPIES_PLUGIN), copies, profile);
      const installed = path.join(profilesRoot, profile, 'plugins', COPIES_PLUGIN);
      assert.equal(fs.existsSync(path.join(installed, '__init__.py')), copies, profile);
      if (copies) {
        assert.deepEqual(config.agent.disabled_toolsets, ['delegation'], profile);
        assert.equal(fs.readFileSync(path.join(installed, 'plugin.yaml'), 'utf8'),
          fs.readFileSync(path.join(path.dirname(new URL(import.meta.url).pathname), 'hermes-plugins', COPIES_PLUGIN, 'plugin.yaml'), 'utf8'));
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('Claude DirectSDK is provisioned unchanged for agent, Google-agent, and bot profiles', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-claude-plugin-'));
  const profilesRoot = path.join(root, 'profiles');
  try {
    provisionHermesRuntimeProfiles({ profilesRoot });
    for (const profile of [MIAOS_AGENT_HERMES_PROFILE, MIAOS_AGENT_GOOGLE_HERMES_PROFILE,
      MIAOS_BOT_HERMES_PROFILE, MIAOS_BOT_GOOGLE_HERMES_PROFILE]) {
      const installed = path.join(profilesRoot, profile, 'plugins', CLAUDE_SUBSCRIPTION_PLUGIN);
      for (const file of ['plugin.yaml', '__init__.py', 'directsdk.py', 'directsdk_setup.py', 'LICENSE']) {
        assert.equal(
          fs.readFileSync(path.join(installed, file), 'utf8'),
          fs.readFileSync(path.join(CLAUDE_SUBSCRIPTION_PLUGIN_SOURCE, file), 'utf8'),
          `${profile}/${file}`
        );
      }
    }

    const agentPlugin = path.join(profilesRoot, MIAOS_AGENT_HERMES_PROFILE, 'plugins', CLAUDE_SUBSCRIPTION_PLUGIN);
    const before = fs.statSync(path.join(agentPlugin, 'plugin.yaml')).mtimeMs;
    provisionHermesRuntimeProfiles({ profilesRoot });
    assert.equal(fs.statSync(path.join(agentPlugin, 'plugin.yaml')).mtimeMs, before);

    const unmanagedRoot = path.join(root, 'unmanaged-profiles');
    const unmanaged = path.join(unmanagedRoot, MIAOS_AGENT_HERMES_PROFILE, 'plugins', CLAUDE_SUBSCRIPTION_PLUGIN);
    fs.mkdirSync(unmanaged, { recursive: true });
    fs.writeFileSync(path.join(unmanaged, 'plugin.yaml'), 'user-owned');
    assert.throws(
      () => provisionHermesRuntimeProfiles({ profilesRoot: unmanagedRoot }),
      /refusing to overwrite unmanaged Hermes plugin/
    );
    assert.equal(fs.readFileSync(path.join(unmanaged, 'plugin.yaml'), 'utf8'), 'user-owned');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Mia provisions agent and bot configurations in the shared Hermes runtime', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-bot-'));
  const profileRoot = path.join(root, 'profiles');
  const result = provisionHermesRuntimeProfiles({ profilesRoot: profileRoot });

  assert.equal(result.agent.profile, MIAOS_AGENT_HERMES_PROFILE);
  assert.equal(result.bot.profile, MIAOS_BOT_HERMES_PROFILE);
  assert.equal(result.changed, true);
  const agentConfig = fs.readFileSync(
    path.join(profileRoot, MIAOS_AGENT_HERMES_PROFILE, 'config.yaml'),
    'utf8'
  );
  assert.match(agentConfig, /toolsets:\n  - file\n  - terminal\n  - memory\n  - session_search\n  - todo\n  - clarify/);
  assert.match(agentConfig, /coding_context: off/);
  assert.doesNotMatch(agentConfig, /\n  - web\n|onepassword:\n    enabled: true|op:\/\//);
  const profileDir = path.join(profileRoot, MIAOS_BOT_HERMES_PROFILE);
  const config = fs.readFileSync(path.join(profileDir, 'config.yaml'), 'utf8');
  // A bot's profile names the tools it uses in chat, the same list its
  // scheduled runs get (botToolsets): web search, files, the guarded terminal.
  assert.match(config, /toolsets:\n  - web\n  - file\n  - terminal\n  - todo\n  - clarify\n/);
  assert.doesNotMatch(config, /  - memory\n|  - session_search\n/, 'no memory or session search shared across bots');
  assert.match(config, /coding_context: off/);
  assert.match(config, /max_turns: 100/);
  // One compression size for every profile; Mia compacts chats herself, so
  // Hermes' own compaction mid-turn is off.
  for (const profile of [MIAOS_AGENT_HERMES_PROFILE, MIAOS_AGENT_GOOGLE_HERMES_PROFILE, MIAOS_BOT_HERMES_PROFILE, MIAOS_BOT_GOOGLE_HERMES_PROFILE]) {
    assert.match(fs.readFileSync(path.join(profileRoot, profile, 'config.yaml'), 'utf8'),
      /compression:\n  enabled: false\n  threshold_tokens: 300000\n  protect_last_n: 20\n  min_tail_user_messages: 3/, profile);
  }
  assert.match(agentConfig, /approvals:\n  mode: "off"/);
  assert.match(config, /approvals:\n  mode: "off"/);
  assert.match(config, /onepassword:\n    enabled: false/);
  assert.doesNotMatch(config, /memory|skills|op:\/\//);
  // Only Mia's own agent may write bot instructions (AGENTS.md); bot workers
  // keep Hermes' protected-instruction gate.
  assert.match(agentConfig, /security:\n  protected_instruction_files: false/);
  assert.match(
    fs.readFileSync(path.join(profileRoot, MIAOS_AGENT_GOOGLE_HERMES_PROFILE, 'config.yaml'), 'utf8'),
    /security:\n  protected_instruction_files: false/
  );
  assert.doesNotMatch(config, /security:|protected_instruction/);
  assert.doesNotMatch(
    fs.readFileSync(path.join(profileRoot, MIAOS_BOT_GOOGLE_HERMES_PROFILE, 'config.yaml'), 'utf8'),
    /security:|protected_instruction/
  );
  assert.equal(fs.statSync(profileDir).mode & 0o777, 0o700);
  assert.equal(fs.statSync(path.join(profileDir, 'config.yaml')).mode & 0o777, 0o600);

  const unchanged = provisionHermesRuntimeProfiles({ profilesRoot: profileRoot });
  assert.equal(unchanged.changed, false);
});

test('every profile leaves work cut off by a close to Mia, not to Hermes auto-continue', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-auto-continue-'));
  const profilesRoot = path.join(root, 'profiles');
  try {
    provisionHermesRuntimeProfiles({ profilesRoot });
    for (const profile of [
      MIAOS_AGENT_HERMES_PROFILE, MIAOS_AGENT_GOOGLE_HERMES_PROFILE, MIAOS_BOT_HERMES_PROFILE, MIAOS_BOT_GOOGLE_HERMES_PROFILE,
    ]) {
      const config = fs.readFileSync(path.join(profilesRoot, profile, 'config.yaml'), 'utf8');
      assert.match(config, /\ndesktop:\n  auto_continue:\n    enabled: false\n/, profile);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('background_review defaults to enabled for gateway/agent profiles and disabled for the bot-worker profile', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-bg-review-'));
  const profilesRoot = path.join(root, 'profiles');
  const previous = process.env.MIAOS_BACKGROUND_REVIEW;
  try {
    delete process.env.MIAOS_BACKGROUND_REVIEW;
    provisionHermesRuntimeProfiles({ profilesRoot });
    const agent = fs.readFileSync(path.join(profilesRoot, MIAOS_AGENT_HERMES_PROFILE, 'config.yaml'), 'utf8');
    const googleAgent = fs.readFileSync(path.join(profilesRoot, MIAOS_AGENT_GOOGLE_HERMES_PROFILE, 'config.yaml'), 'utf8');
    const bot = fs.readFileSync(path.join(profilesRoot, MIAOS_BOT_HERMES_PROFILE, 'config.yaml'), 'utf8');
    const googleBot = fs.readFileSync(path.join(profilesRoot, MIAOS_BOT_GOOGLE_HERMES_PROFILE, 'config.yaml'), 'utf8');
    assert.match(agent, /auxiliary:\n  background_review:\n    enabled: true/);
    assert.match(googleAgent, /auxiliary:\n  background_review:\n    enabled: true/);
    assert.match(bot, /auxiliary:\n  background_review:\n    enabled: false/);
    assert.match(googleBot, /auxiliary:\n  background_review:\n    enabled: false/);
  } finally {
    if (previous === undefined) delete process.env.MIAOS_BACKGROUND_REVIEW;
    else process.env.MIAOS_BACKGROUND_REVIEW = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MIAOS_BACKGROUND_REVIEW=all enables background_review everywhere, =off disables it everywhere', () => {
  const previous = process.env.MIAOS_BACKGROUND_REVIEW;
  try {
    const allRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-bg-review-all-'));
    const allProfilesRoot = path.join(allRoot, 'profiles');
    process.env.MIAOS_BACKGROUND_REVIEW = 'all';
    provisionHermesRuntimeProfiles({ profilesRoot: allProfilesRoot });
    const allBot = fs.readFileSync(path.join(allProfilesRoot, MIAOS_BOT_HERMES_PROFILE, 'config.yaml'), 'utf8');
    assert.match(allBot, /auxiliary:\n  background_review:\n    enabled: true/);
    fs.rmSync(allRoot, { recursive: true, force: true });

    const offRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-bg-review-off-'));
    const offProfilesRoot = path.join(offRoot, 'profiles');
    process.env.MIAOS_BACKGROUND_REVIEW = 'off';
    provisionHermesRuntimeProfiles({ profilesRoot: offProfilesRoot });
    const offAgent = fs.readFileSync(path.join(offProfilesRoot, MIAOS_AGENT_HERMES_PROFILE, 'config.yaml'), 'utf8');
    const offBot = fs.readFileSync(path.join(offProfilesRoot, MIAOS_BOT_HERMES_PROFILE, 'config.yaml'), 'utf8');
    assert.match(offAgent, /auxiliary:\n  background_review:\n    enabled: false/);
    assert.match(offBot, /auxiliary:\n  background_review:\n    enabled: false/);
    fs.rmSync(offRoot, { recursive: true, force: true });
  } finally {
    if (previous === undefined) delete process.env.MIAOS_BACKGROUND_REVIEW;
    else process.env.MIAOS_BACKGROUND_REVIEW = previous;
  }
});

test('Mia registers its bundled Google Workspace MCP tool list for Mia and all Bots', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-google-'));
  const profilesRoot = path.join(root, 'profiles');
  const python = path.join(root, 'python');
  fs.writeFileSync(python, 'python');
  const previous = {
    HERMES_PYTHON: process.env.HERMES_PYTHON,
    MIA_GOOGLE_BROKER_URL: process.env.MIA_GOOGLE_BROKER_URL,
    MIA_GOOGLE_BROKER_RUN_TOKEN: process.env.MIA_GOOGLE_BROKER_RUN_TOKEN,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    GOOGLE_WORKSPACE_CLI_CONFIG_DIR: process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR,
  };
  try {
    process.env.HERMES_PYTHON = python;
    process.env.MIA_GOOGLE_BROKER_URL = 'http://127.0.0.1:54321';
    process.env.MIA_GOOGLE_BROKER_RUN_TOKEN = 'r'.repeat(43);
    process.env.HOME = root;
    process.env.GOOGLE_WORKSPACE_CLI_CONFIG_DIR = path.join(root, 'google-profile');
    assert.equal(googleWorkspaceToolsConfigured(), true);
    const configuredBrokerUrl = process.env.MIA_GOOGLE_BROKER_URL;
    delete process.env.MIA_GOOGLE_BROKER_URL;
    assert.equal(googleWorkspaceToolsConfigured(), false);
    process.env.MIA_GOOGLE_BROKER_URL = configuredBrokerUrl;
    provisionHermesRuntimeProfiles({ profilesRoot });
    const agent = fs.readFileSync(path.join(profilesRoot, MIAOS_AGENT_HERMES_PROFILE, 'config.yaml'), 'utf8');
    const googleAgent = fs.readFileSync(path.join(profilesRoot, MIAOS_AGENT_GOOGLE_HERMES_PROFILE, 'config.yaml'), 'utf8');
    const bot = fs.readFileSync(path.join(profilesRoot, MIAOS_BOT_HERMES_PROFILE, 'config.yaml'), 'utf8');
    const googleBot = fs.readFileSync(path.join(profilesRoot, MIAOS_BOT_GOOGLE_HERMES_PROFILE, 'config.yaml'), 'utf8');
    assert.doesNotMatch(agent, /mcp_servers|google_sheets_get|google_docs_create|google_slides/);
    assert.match(googleAgent, /mcp_servers:\n  google:/);
    assert.match(googleAgent, /google_sheets_get/);
    assert.match(googleAgent, /google_docs_create/);
    assert.match(googleAgent, /google_slides_add_text_slide/);
    assert.doesNotMatch(bot, /mcp_servers|MIA_GOOGLE_BROKER_URL|MIA_GOOGLE_BROKER_RUN_TOKEN/);
    assert.match(googleBot, /mcp_servers:\n  google:/);
    assert.match(googleBot, /google_gmail_list/);
    assert.match(googleBot, /google_calendar_create/);
    assert.match(googleBot, /google_drive_create/);
    assert.match(googleBot, /google_drive_update_metadata/);
    assert.match(googleBot, /google_drive_create_file/);
    assert.match(googleBot, /google_drive_update_content/);
    assert.match(googleBot, /google_drive_get_content/);
    assert.doesNotMatch(googleBot, /google_drive_trash_file/);
    assert.match(googleAgent, /google_drive_get_content/);
    for (const profile of [googleAgent, googleBot]) {
      assert.doesNotMatch(profile, /MIA_GOOGLE_BROKER_|\$\{env:/, 'broker transport credentials and references stay outside model-readable config');
      assert.doesNotMatch(profile, /r{43}/, 'the broker credential is never written to a model-readable profile');
      assert.doesNotMatch(profile, /HERMES_GWS_BIN|GOOGLE_WORKSPACE_CLI_CONFIG_DIR/);
      assert.doesNotMatch(profile, /\nterminal:/, 'without a configured workspace there is no terminal setup');
      assert.match(profile, /\ntools:\n  tool_search:\n    enabled: "off"\n/, 'Google tools are shown directly, not behind tool_search');
    }
    assert.doesNotMatch(bot, /tool_search/);
    // Hermes exposes mcp__<server>__<tool>; Claude refuses names over 50.
    for (const name of GOOGLE_WORKSPACE_MCP_TOOLS) {
      const exposed = `mcp__${GOOGLE_WORKSPACE_MCP_SERVER.replace(/-/g, '_')}__${name}`;
      assert.ok(exposed.length <= 50, `${exposed} is ${exposed.length} characters`);
    }
    assert.match(googleBot, /google_sheets_get/);
    assert.match(googleBot, /google_docs_create/);
    assert.match(googleBot, /google_slides_add_text_slide/);
    // Registration is broker-based and does not inherit HOME/USERPROFILE.
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    provisionHermesRuntimeProfiles({ profilesRoot });
    const windowsBot = fs.readFileSync(path.join(profilesRoot, MIAOS_BOT_GOOGLE_HERMES_PROFILE, 'config.yaml'), 'utf8');
    assert.match(windowsBot, /mcp_servers:\n  google:/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('search-only profile configuration omits terminal setup and retains its advisory tool list', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-search-only-'));
  const profilesRoot = path.join(root, 'profiles');
  const result = provisionHermesRuntimeProfiles({ profilesRoot, searchOnly: true });
  const config = fs.readFileSync(
    path.join(profilesRoot, MIAOS_AGENT_HERMES_PROFILE, 'config.yaml'),
    'utf8'
  );

  assert.equal(result.changed, true);
  assert.match(config, /toolsets:\n  - web\n  - todo\n  - clarify/);
  assert.match(config, /max_turns: 200/);
  assert.doesNotMatch(config, /terminal|file|memory|session_search/);

  const botConfig = fs.readFileSync(
    path.join(profilesRoot, MIAOS_BOT_HERMES_PROFILE, 'config.yaml'),
    'utf8'
  );
  assert.doesNotMatch(botConfig, /terminal|file|memory|session_search/);
});

test('full Mia profile binds terminal work to the app workspace and shell browser guard', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-workspace-'));
  const profilesRoot = path.join(root, 'profiles');
  const workspaceDir = path.join(root, 'Documents', 'mia');
  try {
    provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir });
    const config = fs.readFileSync(
      path.join(profilesRoot, MIAOS_AGENT_HERMES_PROFILE, 'config.yaml'),
      'utf8'
    );
    const guardPath = path.join(root, 'miaos-shell-guard.sh');
    const guard = fs.readFileSync(guardPath, 'utf8');
    assert.match(config, /terminal:\n  cwd: .*Documents[\\/]mia/);
    assert.match(config, /shell_init_files:\n    - .*miaos-shell-guard\.sh/);
    assert.match(config, /auto_source_bashrc: false/);
    assert.match(guard, /open\(\) \{ miaos_block_external_browser/);
    assert.match(guard, /osascript\(\) \{ miaos_block_external_browser/);
    assert.match(guard, /firefox\(\) \{ miaos_block_external_browser/);
    assert.equal(fs.statSync(guardPath).mode & 0o777, 0o700);
    assert.equal(fs.existsSync(path.join(workspaceDir, 'AGENTS.md')), true);

    const searchOnlyRoot = path.join(root, 'search-only');
    const searchOnly = provisionHermesRuntimeProfiles({
      profilesRoot: searchOnlyRoot,
      workspaceDir: path.join(root, 'Documents', 'search-only'),
      searchOnly: true,
    });
    const searchConfig = fs.readFileSync(
      path.join(searchOnlyRoot, MIAOS_AGENT_HERMES_PROFILE, 'config.yaml'),
      'utf8'
    );
    assert.equal(searchOnly.agent.changed, true);
    assert.doesNotMatch(searchConfig, /terminal:/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('shell browser guard blocks the reported external open command', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-guard-'));
  try {
    const profilesRoot = path.join(root, 'profiles');
    provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir: path.join(root, 'Documents', 'mia') });
    const guardPath = path.join(root, 'miaos-shell-guard.sh');
    const result = spawnSync(
      '/bin/bash',
      ['-lc', `. "${guardPath}"; open "${path.join(root, 'report.html')}"`],
      { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', MIAOS_HERMES_GUARD_BIN: path.join(root, 'missing') } },
    );
    assert.equal(result.status, 126);
    assert.match(result.stderr, /external browser launch is disabled/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Mia upgrades its earlier managed bot profile without blocking startup', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-bot-upgrade-'));
  const profilesRoot = path.join(root, 'profiles');
  const botDir = path.join(profilesRoot, MIAOS_BOT_HERMES_PROFILE);
  fs.mkdirSync(botDir, { recursive: true });
  fs.writeFileSync(
    path.join(botDir, 'config.yaml'),
    '# Managed by MiaOS. Bots are bounded task workers, not full agents.\ntoolsets:\n  - web\n'
  );

  const result = provisionHermesRuntimeProfiles({ profilesRoot });
  assert.equal(result.changed, true);
  assert.match(
    fs.readFileSync(path.join(botDir, 'config.yaml'), 'utf8'),
    /^# Managed by Mia\. Runtime permissions are app-owned\./
  );
});

test('default runtime profiles follow HERMES_HOME for isolated installations', () => {
  const previous = process.env.HERMES_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-home-'));
  process.env.HERMES_HOME = root;
  try {
    provisionHermesRuntimeProfiles();
    assert.equal(
      fs.existsSync(path.join(root, 'profiles', MIAOS_AGENT_HERMES_PROFILE, 'config.yaml')),
      true
    );
    assert.equal(
      fs.existsSync(path.join(root, 'profiles', MIAOS_BOT_HERMES_PROFILE, 'config.yaml')),
      true
    );
  } finally {
    if (previous === undefined) delete process.env.HERMES_HOME;
    else process.env.HERMES_HOME = previous;
  }
});

test('full workspace profiles all receive the Ghost-first plugin; search-only profiles do not enable it', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-ghost-first-'));
  const profiles = [MIAOS_AGENT_HERMES_PROFILE, MIAOS_BOT_HERMES_PROFILE,
    MIAOS_AGENT_GOOGLE_HERMES_PROFILE, MIAOS_BOT_GOOGLE_HERMES_PROFILE];
  try {
    const profilesRoot = path.join(root, 'profiles');
    provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir: path.join(root, 'Documents', 'mia') });
    for (const profile of profiles) {
      const config = YAML.parse(fs.readFileSync(path.join(profilesRoot, profile, 'config.yaml'), 'utf8'));
      assert.ok(config.plugins.enabled.includes(GHOST_FIRST_PLUGIN), profile);
      assert.ok(fs.existsSync(path.join(profilesRoot, profile, 'plugins', GHOST_FIRST_PLUGIN, '__init__.py')), profile);
      assert.equal(config.platform_toolsets, undefined, 'does not introduce a gateway CLI toolset override');
    }
    for (const [label, options] of [['search-only', { searchOnly: true, workspaceDir: path.join(root, 'search-workspace') }],
      ['no-workspace', { workspaceDir: '' }]]) {
      const profilesRoot = path.join(root, label, 'profiles');
      provisionHermesRuntimeProfiles({ profilesRoot, ...options });
      for (const profile of profiles) {
        const config = YAML.parse(fs.readFileSync(path.join(profilesRoot, profile, 'config.yaml'), 'utf8'));
        assert.equal(config.terminal, undefined, profile);
        const bot = profile === MIAOS_BOT_HERMES_PROFILE || profile === MIAOS_BOT_GOOGLE_HERMES_PROFILE;
        assert.deepEqual(config.plugins.enabled, [ASK_BEFORE_DO_PLUGIN, PROVIDER_LIMITS_PLUGIN, PRE_REASONING_PLUGIN, ...(bot ? [COPIES_PLUGIN] : [])], profile);
        assert.equal(fs.existsSync(path.join(profilesRoot, profile, 'plugins', PROVIDER_LIMITS_PLUGIN, '__init__.py')), true, profile);
        assert.equal(fs.existsSync(path.join(profilesRoot, profile, 'plugins', ASK_BEFORE_DO_PLUGIN, '__init__.py')), true, profile);
        assert.equal(fs.existsSync(path.join(profilesRoot, profile, 'plugins', GHOST_FIRST_PLUGIN)), false, profile);
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('every chat profile, Mia\'s and the bots\', gets the pre-reasoning plugin and its tool', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-pre-reasoning-'));
  try {
    for (const [label, options] of [['full', { workspaceDir: path.join(root, 'Documents', 'mia') }],
      ['search-only', { searchOnly: true, workspaceDir: path.join(root, 'search-workspace') }]]) {
      const profilesRoot = path.join(root, label, 'profiles');
      provisionHermesRuntimeProfiles({ profilesRoot, ...options });
      const profiles = fs.readdirSync(profilesRoot).filter((name) => fs.existsSync(path.join(profilesRoot, name, 'config.yaml')));
      for (const expected of [MIAOS_AGENT_HERMES_PROFILE, MIAOS_AGENT_GOOGLE_HERMES_PROFILE, MIAOS_BOT_HERMES_PROFILE,
        MIAOS_BOT_GOOGLE_HERMES_PROFILE, MIAOS_BOT_APPS_HERMES_PROFILE, MIAOS_BOT_GOOGLE_APPS_HERMES_PROFILE]) {
        assert.ok(profiles.includes(expected), `${label} ${expected}`);
      }
      for (const profile of profiles) {
        const config = YAML.parse(fs.readFileSync(path.join(profilesRoot, profile, 'config.yaml'), 'utf8'));
        assert.ok(config.plugins.enabled.includes(PRE_REASONING_PLUGIN), `${label} ${profile}`);
        assert.ok(config.toolsets.includes(PRE_REASONING_TOOLSET), `${label} ${profile}`);
        assert.ok(fs.existsSync(path.join(profilesRoot, profile, 'plugins', PRE_REASONING_PLUGIN, '__init__.py')), `${label} ${profile}`);
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('ghost-first guard refuses Hermes browser tools until ghost-cli has run in the session', (t) => {
  const plugin = path.join(path.dirname(new URL(import.meta.url).pathname), 'hermes-plugins', GHOST_FIRST_PLUGIN);
  const script = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("ghost_first", sys.argv[1] + "/__init__.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
hooks = {}
class Ctx:
    def register_hook(self, name, fn): hooks[name] = fn
m.register(Ctx())
h = hooks["pre_tool_call"]
post = hooks["post_tool_call"]
def ran(command, session_id, status="ok"):
    h(tool_name="terminal", args={"command": command}, session_id=session_id)
    post(tool_name="terminal", args={"command": command}, session_id=session_id, status=status)
browse = lambda sid: h(tool_name="browser_navigate", args={"url": "https://linkedin.com"}, session_id=sid)
out = [
  browse("s1"),
  h(tool_name="tool_call", args={"name": "browser_exec"}, session_id="s1"),
  h(tool_name="web_search", args={"query": "x"}, session_id="s1"),
  h(tool_name="terminal", args={"command": "ghost-cli call ghost_instance_create"}, session_id="s1"),
  browse("s1"),
]
post(tool_name="terminal", args={"command": "ghost-cli call ghost_instance_create"}, session_id="s1", status="ok")
out += [browse("s1"), h(tool_name="browser_exec", args={}, session_id="s2")]
for sid, command in [("m1", "echo ghost-cli"), ("m2", "cat ~/ghost-cli.md"), ("m3", "grep -r 'ghost-cli call' ."),
                     ("m4", "true || ghost-cli call x"), ("m5", "false && ghost-cli call x"),
                     ("m6", "if false; then ghost-cli call x; fi"), ("m7", "exit 0; ghost-cli call x"),
                     ("m8", "ghost-cli() { :; }; ghost-cli"), ("m9", "true # ghost-cli call x")]:
    ran(command, sid)
    out.append(browse(sid))
ran("ghost-cli call ghost_instance_create", "b1", status="blocked")
out.append(browse("b1"))
for sid, command in [("r1", "cd /tmp; ghost-cli call x"), ("r2", "GHOST_TIMEOUT=5 /usr/local/bin/ghost-cli call x"), ("r3", "ghost-cli call x | head")]:
    ran(command, sid)
    out.append(browse(sid))
ran("ghost-cli call ghost_instance_create", "f1", status="error")
out.append(browse("f1"))
print(json.dumps(out))
`;
  const run = spawnSync('python3', ['-c', script, plugin], { encoding: 'utf8' });
  if (run.error && run.error.code === 'ENOENT') return t.skip('python3 is not installed');
  assert.equal(run.status, 0, run.stderr);
  const [first, bridged, other, ghost, beforeItRan, afterGhost, otherSession, ...rest] = JSON.parse(run.stdout);
  assert.equal(first.action, 'block');
  assert.match(first.message, /There is no ghost-cli call in this session yet\. Use ghost-cli first/);
  assert.equal(bridged.action, 'block', 'the tool_call bridge cannot reach a browser tool either');
  assert.equal(other, null);
  assert.equal(ghost, null);
  assert.equal(beforeItRan.action, 'block', 'a ghost-cli command counts only once it has run');
  assert.equal(afterGhost, null, 'after ghost-cli the built-in browser is the fallback');
  assert.equal(otherSession.action, 'block', 'each session tries ghost-cli first');
  const [echo, cat, grep, orElse, andThen, inIf, afterExit, asFunction, inComment, blocked, chained, prefixed, piped, failed] = rest;
  for (const [label, result] of [['echo', echo], ['cat', cat], ['grep', grep], ['a comment', inComment]]) {
    assert.equal(result.action, 'block', `${label} only mentions ghost-cli`);
  }
  for (const [label, result] of [['after ||', orElse], ['after &&', andThen], ['inside if', inIf], ['after exit', afterExit], ['a function named ghost-cli', asFunction]]) {
    assert.equal(result.action, 'block', `ghost-cli ${label} may never have run`);
  }
  assert.equal(blocked.action, 'block', 'a blocked ghost-cli call never ran');
  for (const [label, result] of [['after cd ;', chained], ['with env and full path', prefixed], ['piped', piped]]) {
    assert.equal(result, null, `ghost-cli ${label} is a real attempt`);
  }
  assert.equal(failed, null, 'a ghost-cli run that failed still unlocks the fallback');
});

test('the latest turn model becomes the profile default and survives re-provisioning', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'miaos-hermes-profile-model-'));
  const profilesRoot = path.join(root, 'profiles');
  try {
    provisionHermesRuntimeProfiles({ profilesRoot });
    const agentConfig = path.join(profilesRoot, MIAOS_AGENT_HERMES_PROFILE, 'config.yaml');
    const botConfig = path.join(profilesRoot, MIAOS_BOT_HERMES_PROFILE, 'config.yaml');
    // No turn yet: no guessed default, only the large-context switch confirmation turned off.
    assert.match(fs.readFileSync(agentConfig, 'utf8'), /^model:\n  switch_context_confirm_tokens: 0\ntoolsets:/m);
    assert.doesNotMatch(fs.readFileSync(agentConfig, 'utf8'), /^  default:/m);

    assert.equal(setHermesProfileModel(MIAOS_AGENT_HERMES_PROFILE,
      { provider: 'openai-codex', model: 'gpt-5.6-luna' }, { profilesRoot }), true);
    let config = fs.readFileSync(agentConfig, 'utf8');
    assert.match(config, /^# Managed by Mia[^\n]*\nmodel:\n  default: "gpt-5\.6-luna"\n  provider: "openai-codex"\n  switch_context_confirm_tokens: 0\ntoolsets:/);
    // Only the turn's own profile changes.
    assert.doesNotMatch(fs.readFileSync(botConfig, 'utf8'), /^  default:/m);
    // The same model again is a no-op; a new pick replaces the block.
    assert.equal(setHermesProfileModel(MIAOS_AGENT_HERMES_PROFILE,
      { provider: 'openai-codex', model: 'gpt-5.6-luna' }, { profilesRoot }), false);
    assert.equal(setHermesProfileModel(MIAOS_AGENT_HERMES_PROFILE,
      { provider: 'deepseek', model: 'deepseek-flash' }, { profilesRoot }), true);
    config = fs.readFileSync(agentConfig, 'utf8');
    assert.equal(config.match(/^model:/gm).length, 1);
    assert.match(config, /default: "deepseek-flash"\n  provider: "deepseek"\n  switch_context_confirm_tokens: 0\n/,
      'a model switch keeps the confirmation off');
    // On a Claude sign-in the helpers a turn hands work to run on the small
    // model; they stay on the turn's provider, and any other pick removes it.
    assert.doesNotMatch(config, /^delegation:/m);
    assert.equal(setHermesProfileModel(MIAOS_AGENT_HERMES_PROFILE,
      { provider: 'claude-subscription-directsdk-experimental', model: 'claude-sonnet-5-5[1m]' }, { profilesRoot }), true);
    config = fs.readFileSync(agentConfig, 'utf8');
    assert.match(config, /switch_context_confirm_tokens: 0\ndelegation:\n  model: "claude-haiku-5-5"\ntoolsets:/);
    assert.doesNotMatch(config, /^delegation:\n(?:  .*\n)*  provider:/m);
    assert.equal(setHermesProfileModel(MIAOS_AGENT_HERMES_PROFILE,
      { provider: 'deepseek', model: 'deepseek-flash' }, { profilesRoot }), true);
    config = fs.readFileSync(agentConfig, 'utf8');
    assert.doesNotMatch(config, /^delegation:/m);
    assert.equal(config.match(/^model:/gm).length, 1);

    // Boot-time provisioning keeps the recorded model and the setting.
    provisionHermesRuntimeProfiles({ profilesRoot });
    assert.match(fs.readFileSync(agentConfig, 'utf8'), /default: "deepseek-flash"\n  provider: "deepseek"\n  switch_context_confirm_tokens: 0\n/);
    assert.equal(fs.readFileSync(agentConfig, 'utf8').match(/switch_context_confirm_tokens/g).length, 1);

    // Incomplete or unsafe selections and unmanaged configs are ignored.
    assert.equal(setHermesProfileModel(MIAOS_AGENT_HERMES_PROFILE, { model: 'x' }, { profilesRoot }), false);
    assert.equal(setHermesProfileModel(MIAOS_AGENT_HERMES_PROFILE,
      { provider: 'deepseek', model: 'a\nmodel: evil' }, { profilesRoot }), false);
    assert.equal(setHermesProfileModel('../escape', { provider: 'p', model: 'm' }, { profilesRoot }), false);
    fs.writeFileSync(botConfig, 'model: mine\n');
    assert.equal(setHermesProfileModel(MIAOS_BOT_HERMES_PROFILE, { provider: 'p', model: 'm' }, { profilesRoot }), false);
    assert.equal(fs.readFileSync(botConfig, 'utf8'), 'model: mine\n');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('Google workspace profiles keep browser guards and MCP registration through provider switches', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mia-google-browser-switch-'));
  const profilesRoot = path.join(root, 'profiles'), workspaceDir = path.join(root, 'workspace');
  const profiles = [MIAOS_AGENT_GOOGLE_HERMES_PROFILE, MIAOS_BOT_GOOGLE_HERMES_PROFILE];
  const previous = new Map(['HERMES_PYTHON', 'MIA_GOOGLE_BROKER_URL', 'MIA_GOOGLE_BROKER_RUN_TOKEN'].map(key => [key, process.env[key]]));
  const python = path.join(root, 'fixture-python'); fs.writeFileSync(python, 'fixture only');
  process.env.HERMES_PYTHON = python;
  process.env.MIA_GOOGLE_BROKER_URL = 'http://127.0.0.1:54321';
  process.env.MIA_GOOGLE_BROKER_RUN_TOKEN = 'r'.repeat(43);
  try {
    provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir });
    for (const selection of [{ provider: 'openai-codex', model: 'gpt-5.6-luna' }, { provider: 'deepseek', model: 'deepseek-flash' }]) {
      for (const profile of profiles) assert.equal(setHermesProfileModel(profile, selection, { profilesRoot }), true);
      provisionHermesRuntimeProfiles({ profilesRoot, workspaceDir });
      for (const profile of profiles) {
        const config = YAML.parse(fs.readFileSync(path.join(profilesRoot, profile, 'config.yaml'), 'utf8'));
        assert.deepEqual(config.model, { default: selection.model, provider: selection.provider, switch_context_confirm_tokens: 0 });
        assert.equal(config.terminal.cwd, workspaceDir);
        assert.equal(config.terminal.auto_source_bashrc, false);
        assert.equal(config.terminal.shell_init_files.length, 1);
        const guardPath = config.terminal.shell_init_files[0];
        const guard = spawnSync('/bin/bash', ['-c', '. "$1"; open "$2"', 'mia-guard-test', guardPath, path.join(workspaceDir, 'report.html')],
          { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
        assert.equal(guard.status, 126, profile);
        assert.match(guard.stderr, /external browser launch is disabled/i);
        assert.ok(config.plugins.enabled.includes(GHOST_FIRST_PLUGIN), profile);
        assert.ok(config.mcp_servers.google.tools.include.includes('google_sheets_get'), 'MCP registration survives model/provider changes');
        assert.equal(config.platform_toolsets, undefined, 'top-level lists do not change the approved gateway defaults');
        const plugin = path.join(profilesRoot, profile, 'plugins', GHOST_FIRST_PLUGIN, '__init__.py');
        const check = spawnSync('python3', ['-c', `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("installed_ghost_guard", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
hooks = {}
class Ctx:
    def register_hook(self, name, fn): hooks[name] = fn
m.register(Ctx())
result = hooks["pre_tool_call"](tool_name="browser_navigate", args={"url":"https://example.test"}, session_id="fixture-session")
print(json.dumps({"blocked":result.get("action") == "block"}))
`, plugin], { encoding: 'utf8' });
        assert.equal(check.status, 0, 'installed Google-profile plugin runs');
        assert.equal(JSON.parse(check.stdout).blocked, true);
      }
    }
  } finally {
    for (const [key, value] of previous) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
